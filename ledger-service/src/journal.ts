import type { PoolClient } from 'pg';
import type { LedgerEntry } from './posting.js';

/** Uma linha do livro-razão, já ligada à transação a que pertence. */
export interface JournalLine extends LedgerEntry {
  transactionId: string;
  currency: string;
}

export interface AuditRecord {
  transactionId: string;
  oldState: Record<string, unknown> | null;
  newState: Record<string, unknown>;
}

/**
 * Lançamentos já gravados de cada transação, para desfazê-los em um estorno ou em uma devolução.
 * Só trazem o lado desta divisão, que fecha sozinho: o outro lado é desfeito pela outra divisão.
 */
export async function entriesOf(
  client: PoolClient,
  transactionIds: string[],
): Promise<Map<string, LedgerEntry[]>> {
  const entries = new Map<string, LedgerEntry[]>();
  if (transactionIds.length === 0) return entries;

  const { rows } = await client.query<{
    transaction_id: string;
    account_id: string;
    entry_type: LedgerEntry['type'];
    amount_cents: string;
  }>(
    `SELECT transaction_id, account_id, entry_type, amount_cents
       FROM ledger_entries WHERE transaction_id = ANY($1)`,
    [transactionIds],
  );
  for (const row of rows) {
    const list = entries.get(row.transaction_id) ?? [];
    list.push({
      accountId: row.account_id,
      type: row.entry_type,
      amountCents: BigInt(row.amount_cents),
    });
    entries.set(row.transaction_id, list);
  }
  return entries;
}

export async function audit(
  client: PoolClient,
  action: string,
  records: AuditRecord[],
): Promise<void> {
  if (records.length === 0) return;
  await client.query(
    `INSERT INTO audit_logs (entity_type, entity_id, action, actor_id, old_state, new_state)
     SELECT 'TRANSACTION', id, $1, 'ledger-service', old_state, new_state
       FROM unnest($2::uuid[], $3::jsonb[], $4::jsonb[]) AS r (id, old_state, new_state)`,
    [
      action,
      records.map((record) => record.transactionId),
      records.map(({ oldState }) => oldState && JSON.stringify(oldState)),
      records.map(({ newState }) => JSON.stringify(newState)),
    ],
  );
}

/**
 * Grava os lançamentos e leva cada um ao saldo da conta. Deve ser a última etapa da transação SQL,
 * por causa das travas de saldo (veja updateBalances).
 */
export async function postEntries(client: PoolClient, lines: JournalLine[]): Promise<void> {
  if (lines.length === 0) return;
  // Um único comando para o lote: o banco confere, ao fim dele, se cada lançamento fecha.
  // created_at usa o NOW() da transação SQL, igual em todas as linhas de um lançamento.
  await client.query(
    `INSERT INTO ledger_entries (transaction_id, account_id, entry_type, amount_cents, currency)
     SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::bigint[], $5::text[])`,
    [
      lines.map((line) => line.transactionId),
      lines.map((line) => line.accountId),
      lines.map((line) => line.type),
      lines.map((line) => line.amountCents.toString()),
      lines.map((line) => line.currency),
    ],
  );
  await updateBalances(client, lines);
}

/**
 * Leva os lançamentos ao saldo das contas. O débito sai do valor reservado, porque todo dinheiro
 * que sai de uma conta foi reservado na criação da transação; o crédito entra no disponível. As
 * contas internas não têm linha em account_balances e ficam de fora.
 *
 * As linhas de saldo ficam travadas até o COMMIT, e um mesmo lojista aparece em lotes simultâneos.
 * Por isso esta é a última etapa: outro lote espera só pelo COMMIT em si. As linhas são travadas
 * sempre na mesma ordem, para que dois lotes nunca esperem um pelo outro.
 */
async function updateBalances(client: PoolClient, entries: LedgerEntry[]): Promise<void> {
  const changes = new Map<string, { available: bigint; held: bigint }>();
  for (const { accountId, type, amountCents } of entries) {
    const change = changes.get(accountId) ?? { available: 0n, held: 0n };
    if (type === 'DEBIT') change.held -= amountCents;
    else change.available += amountCents;
    changes.set(accountId, change);
  }

  const ids = [...changes.keys()];
  await client.query(
    `SELECT 1 FROM account_balances
      WHERE account_id = ANY($1) ORDER BY account_id FOR NO KEY UPDATE`,
    [ids],
  );
  await client.query(
    `UPDATE account_balances b
        SET available_cents = b.available_cents + c.available,
            held_cents = b.held_cents + c.held,
            updated_at = NOW()
       FROM unnest($1::uuid[], $2::bigint[], $3::bigint[]) AS c (account_id, available, held)
      WHERE b.account_id = c.account_id`,
    [
      ids,
      [...changes.values()].map(({ available }) => available.toString()),
      [...changes.values()].map(({ held }) => held.toString()),
    ],
  );
}
