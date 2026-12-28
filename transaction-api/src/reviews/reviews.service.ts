import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import {
  Database,
  type EventTransaction,
  Outbox,
  REVIEW_QUEUE_LIMIT,
  RISK_RULES,
  riskDecisionEvent,
  type RiskReason,
  type RiskRule,
  type TransactionType,
} from '@payments/shared';
import { releaseFunds } from '../accounts/balances.js';
import type { ReviewDecisionDto, ReviewQueueQuery } from './reviews.dto.js';

const HISTORY_LIMIT = 10;
const REVIEW_ACTION = 'MANUALLY_REVIEWED';

const ORDER_BY = {
  // Entre riscos iguais, vem antes quem espera há mais tempo. Sem o NULLS LAST, o PostgreSQL
  // colocaria no topo uma transação sem pontuação.
  risk: 'risk_score DESC NULLS LAST, created_at, id',
  oldest: 'created_at, id',
} as const;

const COLUMNS = `t.id, t.type, t.account_id, t.counterparty_id, t.amount_cents, t.currency, t.card_brand,
  t.card_last4, t.status, t.risk_score, t.risk_reasons, t.created_at`;

interface ReviewRow extends EventTransaction {
  card_brand: string | null;
  card_last4: string | null;
  status: string;
  risk_score: number | null;
  risk_reasons: RiskReason[];
}

interface NamedReviewRow extends ReviewRow {
  account_ref: string;
  counterparty_ref: string;
}

type SummaryRow = Record<RiskRule, number> & {
  currency: string;
  count: number;
  amount_cents: string;
  multiple_rules: number;
  oldest: Date;
};

export interface ReviewItem {
  id: string;
  type: TransactionType;
  status: string;
  account: string;
  counterparty: string;
  amountCents: number;
  currency: string;
  cardBrand: string | null;
  cardLast4: string | null;
  riskScore: number;
  riskReasons: RiskReason[];
  createdAt: string;
}

export interface ReviewQueue {
  /** Números da fila inteira, sem o filtro por regra e sem o limite de `items`. */
  summary: {
    count: number;
    multipleRules: number;
    oldestCreatedAt: string | null;
    amounts: { currency: string; amountCents: number }[];
    countByRule: Record<RiskRule, number>;
  };
  items: ReviewItem[];
}

export interface ReviewDetail extends ReviewItem {
  accountStatus: string;
  accountSince: string;
  counterpartyStatus: string;
  /** Compras e Pix da mesma conta até esta transação, do mais recente para o mais antigo. */
  accountHistory: {
    id: string;
    type: TransactionType;
    counterparty: string;
    amountCents: number;
    currency: string;
    status: string;
    createdAt: string;
  }[];
  decision: { analyst: string; reason: string; decidedAt: string } | null;
}

@Injectable()
export class ReviewsService {
  constructor(
    private readonly db: Database,
    private readonly outbox: Outbox,
  ) {}

  async queue({ sort, rule }: ReviewQueueQuery): Promise<ReviewQueue> {
    const [summary, items] = await Promise.all([
      this.db.query<SummaryRow>(
        `SELECT currency, COUNT(*)::int AS count, SUM(amount_cents) AS amount_cents,
                COUNT(*) FILTER (WHERE jsonb_array_length(risk_reasons) > 1)::int AS multiple_rules,
                ${RISK_RULES.map(
                  (name) =>
                    `COUNT(*) FILTER (WHERE risk_reasons @> '[{"rule": "${name}"}]')::int AS "${name}"`,
                ).join(', ')},
                MIN(created_at) AS oldest
           FROM transactions
          WHERE status = 'FLAGGED'
          GROUP BY currency
          ORDER BY count DESC`,
      ),
      this.db.query<NamedReviewRow>(
        `SELECT ${COLUMNS}, a.external_ref AS account_ref, c.external_ref AS counterparty_ref
           FROM (SELECT *
                   FROM transactions
                  WHERE status = 'FLAGGED' AND ($1::jsonb IS NULL OR risk_reasons @> $1)
                  ORDER BY ${ORDER_BY[sort]}
                  LIMIT ${REVIEW_QUEUE_LIMIT}) t
           JOIN accounts a ON a.id = t.account_id
           JOIN accounts c ON c.id = t.counterparty_id
          ORDER BY ${ORDER_BY[sort]}`,
        [rule ? JSON.stringify([{ rule }]) : null],
      ),
    ]);
    return { summary: summarize(summary.rows), items: items.rows.map(toItem) };
  }

  async findOne(id: string): Promise<ReviewDetail> {
    const { rows } = await this.db.query<
      NamedReviewRow & { account_status: string; account_since: Date; counterparty_status: string }
    >(
      `SELECT ${COLUMNS}, a.external_ref AS account_ref, a.status AS account_status,
              a.created_at AS account_since, c.external_ref AS counterparty_ref,
              c.status AS counterparty_status
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         JOIN accounts c ON c.id = t.counterparty_id
        WHERE t.id = $1 AND t.type IN ('PURCHASE', 'PIX')`,
      [id],
    );
    const review = rows[0];
    if (!review) throw notFound();

    const [history, decision] = await Promise.all([
      // Só até esta transação e só gastos: foi o que o Fraud Engine viu ao marcá-la.
      this.db.query<ReviewRow & { counterparty_ref: string }>(
        `SELECT ${COLUMNS}, c.external_ref AS counterparty_ref
           FROM transactions t
           JOIN accounts c ON c.id = t.counterparty_id
          WHERE t.account_id = $1 AND t.created_at <= $2 AND t.type IN ('PURCHASE', 'PIX')
          ORDER BY t.created_at DESC
          LIMIT ${HISTORY_LIMIT}`,
        [review.account_id, review.created_at],
      ),
      this.db.query<{ actor_id: string; reason: string; created_at: Date }>(
        `SELECT actor_id, new_state ->> 'reason' AS reason, created_at
           FROM audit_logs
          WHERE entity_type = 'TRANSACTION' AND entity_id = $1 AND action = $2`,
        [id, REVIEW_ACTION],
      ),
    ]);
    const decided = decision.rows[0];

    return {
      ...toItem(review),
      accountStatus: review.account_status,
      accountSince: review.account_since.toISOString(),
      counterpartyStatus: review.counterparty_status,
      accountHistory: history.rows.map((row) => ({
        id: row.id,
        type: row.type,
        counterparty: row.counterparty_ref,
        amountCents: Number(row.amount_cents),
        currency: row.currency,
        status: row.status,
        createdAt: row.created_at.toISOString(),
      })),
      decision: decided
        ? {
            analyst: decided.actor_id.replace(/^analyst:/, ''),
            reason: decided.reason,
            decidedAt: decided.created_at.toISOString(),
          }
        : null,
    };
  }

  /**
   * Registra a decisão do analista. Novo status, saldo, auditoria e evento são confirmados juntos.
   * Uma aprovação manual segue para o ledger como qualquer outra; uma rejeição devolve à conta o
   * valor que estava reservado.
   */
  async decide(
    id: string,
    { decision, reason }: ReviewDecisionDto,
    analyst: string,
    traceId: string,
  ): Promise<{ id: string; status: string }> {
    const status = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    // O prefixo impede que um analista seja confundido com um serviço na auditoria.
    const decidedBy = `analyst:${analyst}`;

    return this.db.transaction(async (client) => {
      // Se dois analistas decidem ao mesmo tempo, o segundo espera aqui o primeiro terminar e
      // não encontra mais a transação como FLAGGED.
      const { rows } = await client.query<ReviewRow>(
        `UPDATE transactions t SET status = $2, updated_at = NOW()
          WHERE t.id = $1 AND t.status = 'FLAGGED'
          RETURNING ${COLUMNS}`,
        [id, status],
      );
      const transaction = rows[0];
      if (!transaction) {
        const existing = await client.query('SELECT 1 FROM transactions WHERE id = $1', [id]);
        if (existing.rows.length === 0) throw notFound();
        throw new ConflictException({
          statusCode: 409,
          code: 'NOT_AWAITING_REVIEW',
          message: 'Esta transação não está mais aguardando revisão',
        });
      }

      if (status === 'REJECTED') {
        await releaseFunds(client, transaction.account_id, transaction.amount_cents);
      }
      await client.query(
        `INSERT INTO audit_logs (entity_type, entity_id, action, actor_id, old_state, new_state)
         VALUES ('TRANSACTION', $1, $2, $3, '{"status": "FLAGGED"}', $4)`,
        [id, REVIEW_ACTION, decidedBy, { status, reason, trace_id: traceId }],
      );
      await this.outbox.enqueue(
        client,
        riskDecisionEvent({
          transaction,
          status,
          score: transaction.risk_score ?? 0,
          reasons: transaction.risk_reasons,
          decidedBy,
          traceId,
        }),
      );
      return { id, status };
    });
  }
}

function notFound(): NotFoundException {
  return new NotFoundException('Transação não encontrada');
}

function summarize(rows: SummaryRow[]): ReviewQueue['summary'] {
  const total = (count: (row: SummaryRow) => number) =>
    rows.reduce((sum, row) => sum + count(row), 0);
  const oldest = rows.map((row) => row.oldest.getTime());
  return {
    count: total((row) => row.count),
    multipleRules: total((row) => row.multiple_rules),
    oldestCreatedAt: oldest.length > 0 ? new Date(Math.min(...oldest)).toISOString() : null,
    // Moedas diferentes não se somam.
    amounts: rows.map((row) => ({
      currency: row.currency,
      amountCents: Number(row.amount_cents),
    })),
    countByRule: Object.fromEntries(
      RISK_RULES.map((rule) => [rule, total((row) => row[rule])]),
    ) as Record<RiskRule, number>,
  };
}

function toItem(row: NamedReviewRow): ReviewItem {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    account: row.account_ref,
    counterparty: row.counterparty_ref,
    amountCents: Number(row.amount_cents),
    currency: row.currency,
    cardBrand: row.card_brand,
    cardLast4: row.card_last4,
    riskScore: row.risk_score ?? 0,
    riskReasons: row.risk_reasons,
    createdAt: row.created_at.toISOString(),
  };
}
