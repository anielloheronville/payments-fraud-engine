import type { ShardConnection } from './environment.ts';
import { shardOfAccount } from './load.ts';
import { type Check, equal, format } from './verify.ts';

interface Side {
  count: number;
  cents: string;
  /** Resumo dos ids, valores e situações, que não depende da ordem. */
  fingerprint: string;
}

/** Quanto falta chegar: operações já lançadas na origem e ainda não confirmadas pelo destino. */
export async function countInTransit(shards: ShardConnection[]): Promise<number> {
  const counts = await Promise.all(
    shards.map(async ({ admin }) => {
      const { rows } = await admin.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM transactions WHERE status = 'IN_TRANSIT'`,
      );
      return rows[0]!.count;
    }),
  );
  return counts.reduce((sum, count) => sum + count, 0);
}

/**
 * Confere o que atravessou de uma divisão para outra, comparando os bancos de dados de cada par:
 * nenhum deles sabe, sozinho, se o dinheiro que saiu chegou do outro lado.
 */
export async function verifyTransfers(shards: ShardConnection[]): Promise<Check[]> {
  if (shards.length === 1) return [];
  const checks: Check[] = [];
  let internal = 0n;
  for (const from of shards) {
    for (const to of shards) {
      if (from === to) continue;
      const sent = await sideOf(from, 'NOT is_copy', 'counterparty_id', to);
      const received = await sideOf(to, 'is_copy', 'account_id', from);
      checks.push({
        name: `Da divisão ${from.shard.id} para a ${to.shard.id}: tudo o que saiu chegou igual`,
        passed: sent.count > 0 && JSON.stringify(sent) === JSON.stringify(received),
        detail: `${format(received.count)} de ${format(sent.count)}`,
      });
    }
    internal += await inTransitBalance(from);
  }
  checks.push(
    equal('Soma das contas de dinheiro em trânsito (centavos)', internal, 0),
    equal('Operações ainda em trânsito', await countInTransit(shards), 0),
  );
  return checks;
}

async function sideOf(
  { admin, shard }: ShardConnection,
  rowsToRead: 'is_copy' | 'NOT is_copy',
  otherAccount: 'account_id' | 'counterparty_id',
  other: ShardConnection,
): Promise<Side> {
  const { rows } = await admin.query<Side>(
    `SELECT COUNT(*)::int AS count, COALESCE(SUM(amount_cents), 0) AS cents,
            COALESCE(BIT_XOR(hashtextextended(concat_ws('|', id, type, amount_cents, status), 0)), 0)::text
              AS fingerprint
       FROM transactions
      WHERE ${rowsToRead} AND status IN ('IN_TRANSIT', 'SETTLED', 'REFUNDED', 'RETURNED')
        AND ${otherAccount} IS NOT NULL
        AND ${shardOfAccount(otherAccount, shard)} = $1`,
    [other.shard.id],
  );
  return rows[0]!;
}

async function inTransitBalance({ admin }: ShardConnection): Promise<bigint> {
  const { rows } = await admin.query<{ balance: string }>(
    `SELECT COALESCE(SUM(CASE l.entry_type WHEN 'CREDIT' THEN l.amount_cents
                                           ELSE -l.amount_cents END), 0)::bigint AS balance
       FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
      WHERE a.account_type = 'IN_TRANSIT'`,
  );
  return BigInt(rows[0]!.balance);
}
