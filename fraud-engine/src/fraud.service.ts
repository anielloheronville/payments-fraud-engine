import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type EventEnvelope,
  Outbox,
  parseTransactionReference,
  PermanentError,
  riskDecisionEvent,
  type TransactionReference,
  type TransactionType,
} from '@payments/shared';
import type { PoolClient } from 'pg';
import type { Env } from './config.js';
import { assessRisk, type RiskAssessment, type RiskLimits } from './risk-rules.js';

interface TransactionRow {
  id: string;
  type: TransactionType;
  account_id: string;
  counterparty_id: string | null;
  amount_cents: string; // o driver devolve BIGINT como texto
  currency: string;
  status: string;
  created_at: Date;
  count_in_window: number;
  total_in_window: string;
}

interface Decision extends RiskAssessment {
  transaction: TransactionRow;
  traceId: string | null;
}

@Injectable()
export class FraudService {
  private readonly windowMinutes: number;
  private readonly limits: RiskLimits;

  constructor(
    private readonly outbox: Outbox,
    config: ConfigService<Env, true>,
  ) {
    this.windowMinutes = config.get('FRAUD_WINDOW_MINUTES', { infer: true });
    this.limits = {
      maxAmountCents: config.get('FRAUD_MAX_AMOUNT_CENTS', { infer: true }),
      maxCountInWindow: config.get('FRAUD_MAX_COUNT_IN_WINDOW', { infer: true }),
      maxTotalInWindowCents: config.get('FRAUD_MAX_TOTAL_IN_WINDOW_CENTS', { infer: true }),
    };
  }

  /**
   * Decide as transações de um lote de eventos. Decisão, auditoria e evento usam o `client` do
   * consumer e são confirmados juntos. São sempre as mesmas quatro consultas ao banco, para um
   * evento ou para quinhentos.
   */
  async handle(client: PoolClient, events: EventEnvelope[]): Promise<Record<string, unknown>> {
    const references = events.map((event) =>
      parseTransactionReference(event, 'TRANSACTION_CREATED'),
    );
    const transactions = await this.lockTransactions(client, references);

    const decisions = new Map<string, Decision>();
    let skipped = 0;
    references.forEach(({ transactionId }, index) => {
      const transaction = transactions.get(transactionId);
      if (!transaction) throw new PermanentError('Transação do evento não existe no banco');
      if (transaction.status !== 'PENDING' || decisions.has(transactionId)) {
        skipped += 1; // já decidida, antes ou neste mesmo lote
        return;
      }
      const assessment = assessRisk(
        {
          amountCents: Number(transaction.amount_cents),
          countInWindow: transaction.count_in_window,
          totalInWindowCents: Number(transaction.total_in_window),
        },
        this.limits,
      );
      const traceId = events[index]!.trace_id;
      decisions.set(transactionId, { ...assessment, transaction, traceId });
    });

    if (decisions.size > 0) await this.record(client, [...decisions.values()]);
    const flagged = [...decisions.values()].filter(({ status }) => status === 'FLAGGED').length;
    return { approved: decisions.size - flagged, flagged, skipped };
  }

  /**
   * Trava as transações e soma o que cada conta movimentou na janela que termina em cada uma.
   *
   * Do evento só interessa qual é a transação; os valores vêm do banco, que é a fonte oficial. A
   * janela termina no horário da transação, e não no atual: assim o resultado é o mesmo quando o
   * evento é avaliado com atraso, e operações posteriores não contam contra ela. Depósitos e
   * estornos ficam de fora: não são gastos da conta.
   */
  private async lockTransactions(
    client: PoolClient,
    references: TransactionReference[],
  ): Promise<Map<string, TransactionRow>> {
    const { rows } = await client.query<TransactionRow>(
      `SELECT t.id, t.type, t.account_id, t.counterparty_id, t.amount_cents, t.currency, t.status,
              t.created_at, w.count_in_window, w.total_in_window
         FROM unnest($1::uuid[], $2::timestamptz[]) AS e (id, created_at)
         JOIN transactions t ON t.id = e.id AND t.created_at = e.created_at
        CROSS JOIN LATERAL (
              SELECT COUNT(*)::int AS count_in_window, SUM(h.amount_cents) AS total_in_window
                FROM transactions h
               WHERE h.account_id = t.account_id
                 AND h.type IN ('PURCHASE', 'PIX')
                 AND h.created_at > t.created_at - make_interval(mins => $3)
                 AND h.created_at <= t.created_at) w
          FOR UPDATE OF t`,
      [
        references.map((reference) => reference.transactionId),
        references.map((reference) => reference.createdAt),
        this.windowMinutes,
      ],
    );
    return new Map(rows.map((row) => [row.id, row]));
  }

  private async record(client: PoolClient, decisions: Decision[]): Promise<void> {
    const ids = decisions.map(({ transaction }) => transaction.id);
    await client.query(
      `UPDATE transactions t
          SET status = d.status, risk_score = d.score, risk_reasons = d.reasons, updated_at = NOW()
         FROM unnest($1::uuid[], $2::timestamptz[], $3::text[], $4::smallint[], $5::jsonb[])
              AS d (id, created_at, status, score, reasons)
        WHERE t.id = d.id AND t.created_at = d.created_at`,
      [
        ids,
        decisions.map(({ transaction }) => transaction.created_at),
        decisions.map(({ status }) => status),
        decisions.map(({ score }) => score),
        decisions.map(({ reasons }) => JSON.stringify(reasons)),
      ],
    );
    await client.query(
      `INSERT INTO audit_logs (entity_type, entity_id, action, actor_id, old_state, new_state)
       SELECT 'TRANSACTION', id, 'RISK_ASSESSED', 'fraud-engine', '{"status": "PENDING"}', state
         FROM unnest($1::uuid[], $2::jsonb[]) AS d (id, state)`,
      [
        ids,
        decisions.map(({ status, score, reasons, traceId }) =>
          JSON.stringify({ status, risk_score: score, risk_reasons: reasons, trace_id: traceId }),
        ),
      ],
    );
    await this.outbox.enqueue(
      client,
      ...decisions.map((decision) => riskDecisionEvent({ ...decision, decidedBy: 'fraud-engine' })),
    );
  }
}
