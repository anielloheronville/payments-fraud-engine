import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Database, isUuid, type TransactionType } from '@payments/shared';
import type { StatementQuery } from './accounts.dto.js';

export interface BalanceView {
  accountId: string;
  currency: string;
  /** O que pode ser gasto agora. */
  availableCents: number;
  /** Reservado para operações em avaliação ou em revisão. */
  heldCents: number;
  totalCents: number;
}

export interface StatementView {
  accountId: string;
  currency: string;
  /** Do lançamento mais recente para o mais antigo. */
  entries: {
    id: string;
    transactionId: string;
    type: TransactionType;
    direction: 'CREDIT' | 'DEBIT';
    amountCents: number;
    /** Saldo da conta logo após este lançamento. */
    balanceAfterCents: number;
    counterparty: string | null;
    createdAt: string;
  }[];
  nextCursor: string | null;
}

interface StatementRow {
  id: string;
  transaction_id: string;
  type: TransactionType;
  entry_type: 'CREDIT' | 'DEBIT';
  amount_cents: string; // o driver devolve BIGINT como texto
  balance_after: string;
  counterparty: string | null;
  created_at: Date;
  position: string; // created_at em microssegundos: o Date do JavaScript só guarda milissegundos
}

@Injectable()
export class AccountsService {
  constructor(private readonly db: Database) {}

  async balance(id: string): Promise<BalanceView> {
    // Contas internas do banco não têm linha de saldo e respondem 404.
    const { rows } = await this.db.query<{
      currency: string;
      available_cents: string;
      held_cents: string;
    }>(
      `SELECT a.currency, b.available_cents, b.held_cents
         FROM accounts a JOIN account_balances b ON b.account_id = a.id
        WHERE a.id = $1`,
      [id],
    );
    const row = rows[0];
    if (!row) throw new NotFoundException('Conta não encontrada');
    const availableCents = Number(row.available_cents);
    const heldCents = Number(row.held_cents);
    return {
      accountId: id,
      currency: row.currency,
      availableCents,
      heldCents,
      totalCents: availableCents + heldCents,
    };
  }

  /**
   * Extrato da conta, com o saldo após cada lançamento. O saldo parte do total atual e desconta o
   * que veio depois, na mesma consulta: assim todos os números são do mesmo instante, em qualquer
   * página. Valores reservados não aparecem: só entram no extrato quando são liquidados.
   */
  async statement(id: string, { limit, cursor }: StatementQuery): Promise<StatementView> {
    const { currency } = await this.balance(id);
    const [position, entryId] = cursor ? decodeCursor(cursor) : [null, null];
    const { rows } = await this.db.query<StatementRow>(
      `WITH start AS (
         SELECT 'epoch'::timestamptz + $2::bigint * INTERVAL '1 microsecond' AS created_at
       ), entries AS (
         SELECT id, transaction_id, entry_type, amount_cents, created_at,
                CASE entry_type WHEN 'CREDIT' THEN amount_cents ELSE -amount_cents END AS signed
           FROM ledger_entries
          WHERE account_id = $1
       ), page AS (
         SELECT * FROM entries
          WHERE $2::bigint IS NULL OR (created_at, id) < ((SELECT created_at FROM start), $3::uuid)
          ORDER BY created_at DESC, id DESC
          LIMIT $4
       ), opening AS (
         SELECT (SELECT available_cents + held_cents FROM account_balances WHERE account_id = $1)
                - COALESCE((SELECT SUM(signed) FROM entries
                             WHERE (created_at, id) >= ((SELECT created_at FROM start), $3::uuid)
                          ), 0) AS balance
       )
       SELECT p.id, p.transaction_id, p.entry_type, p.amount_cents, p.created_at,
              (EXTRACT(EPOCH FROM p.created_at) * 1000000)::bigint AS position, t.type, other.external_ref AS counterparty,
              opening.balance - COALESCE(SUM(p.signed) OVER (
                ORDER BY p.created_at DESC, p.id DESC
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS balance_after
         FROM page p
        CROSS JOIN opening
         JOIN transactions t ON t.id = p.transaction_id
         LEFT JOIN accounts other
           ON other.id = CASE t.account_id WHEN $1 THEN t.counterparty_id ELSE t.account_id END
        ORDER BY p.created_at DESC, p.id DESC`,
      [id, position, entryId, limit + 1], // uma linha a mais diz se há outra página
    );

    const last = rows.length > limit ? rows[limit - 1]! : null;
    return {
      accountId: id,
      currency,
      entries: rows.slice(0, limit).map((row) => ({
        id: row.id,
        transactionId: row.transaction_id,
        type: row.type,
        direction: row.entry_type,
        amountCents: Number(row.amount_cents),
        balanceAfterCents: Number(row.balance_after),
        counterparty: row.counterparty,
        createdAt: row.created_at.toISOString(),
      })),
      nextCursor: last && encodeCursor(last.position, last.id),
    };
  }
}

function encodeCursor(position: string, id: string): string {
  return Buffer.from(`${position}|${id}`).toString('base64url');
}

function decodeCursor(cursor: string): [string, string] {
  const [position = '', id] = Buffer.from(cursor, 'base64url').toString().split('|');
  if (!/^\d{1,16}$/.test(position) || !isUuid(id)) {
    throw new BadRequestException('cursor inválido');
  }
  return [position, id];
}
