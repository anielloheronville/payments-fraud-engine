import type pg from 'pg';
import type { DayPlan, DayTotals } from './day-load.ts';
import type { ShardConnection } from './environment.ts';
import { type Check, equal } from './verify.ts';

const CHUNK = 50_000;

/** Uma hora do dia simulado. A hora 24 é o que passou da meia-noite. */
export interface HourStats {
  hour: number;
  operations: number;
  /** Maior quantidade de operações esperando, ao mesmo tempo, pela decisão ou pelo ledger. */
  queue: number;
  medianMs: number | null;
  p95Ms: number | null;
  /** O mesmo que p95Ms, só das operações em que quem recebe está em outra divisão. */
  crossedP95Ms: number | null;
}

/** O caminho de uma operação, com os horários em texto para não perder os microssegundos. */
interface Journey {
  id: string;
  hour: number;
  isCopy: boolean;
  settled: boolean;
  crossed: boolean;
  started: string | null;
  finished: string;
}

/**
 * Mede cada operação do COMMIT que a criou ao COMMIT que a lançou no ledger, pelo relógio do
 * próprio banco (track_commit_timestamp, ligado no docker-compose da simulação).
 *
 * Entre divisões, o que conta é quando o dinheiro chegou a quem recebe, no outro banco de dados.
 * Os relógios são o mesmo, porque os containers estão na mesma máquina.
 */
export async function measureHours(
  shards: ShardConnection[],
  plan: DayPlan,
  startedAt: Date,
): Promise<HourStats[]> {
  const found = (await Promise.all(shards.map(({ admin }) => readJourneys(admin, plan)))).flat();
  const arrivals = new Map(
    found.filter(({ isCopy }) => isCopy).map(({ id, finished }) => [id, finished]),
  );
  const journeys = found
    .filter(({ isCopy }) => !isCopy)
    .map((journey) => ({ ...journey, finished: arrivals.get(journey.id) ?? journey.finished }));

  const db = shards[0]!.admin;
  await db.query(
    `CREATE TEMP TABLE journeys (
       hour INT, settled BOOLEAN, crossed BOOLEAN, started TIMESTAMPTZ, finished TIMESTAMPTZ)`,
  );
  for (let from = 0; from < journeys.length; from += CHUNK) {
    const chunk = journeys.slice(from, from + CHUNK);
    await db.query(
      `INSERT INTO journeys
       SELECT * FROM unnest($1::int[], $2::boolean[], $3::boolean[], $4::timestamptz[],
                            $5::timestamptz[])`,
      [
        chunk.map(({ hour }) => hour),
        chunk.map(({ settled }) => settled),
        chunk.map(({ crossed }) => crossed),
        chunk.map(({ started }) => started),
        chunk.map(({ finished }) => finished),
      ],
    );
  }
  const { rows } = await db.query<HourStats>(
    `WITH moves AS (
       SELECT started AS at, 1 AS change FROM journeys
       UNION ALL
       SELECT finished, -1 FROM journeys
     ), queues AS (
       SELECT LEAST(24, floor(EXTRACT(EPOCH FROM at - $1::timestamptz) * 24000 / $2))::int AS hour,
              SUM(change) OVER (ORDER BY at) AS queue
         FROM moves
     ), peaks AS (
       SELECT hour, MAX(queue)::int AS queue FROM queues GROUP BY hour
     ), waits AS (
       SELECT hour, COUNT(*)::int AS operations,
              percentile_cont(ARRAY[0.5, 0.95]) WITHIN GROUP (
                ORDER BY EXTRACT(EPOCH FROM finished - started) * 1000) FILTER (WHERE settled) AS ms,
              percentile_cont(0.95) WITHIN GROUP (
                ORDER BY EXTRACT(EPOCH FROM finished - started) * 1000)
                FILTER (WHERE settled AND crossed) AS crossed_ms
         FROM journeys GROUP BY hour
     )
     SELECT hour, COALESCE(operations, 0) AS operations, COALESCE(queue, 0) AS queue,
            ms[1] AS "medianMs", ms[2] AS "p95Ms", crossed_ms AS "crossedP95Ms"
       FROM peaks FULL JOIN waits USING (hour) ORDER BY hour`,
    [startedAt, plan.durationMs],
  );
  return rows;
}

async function readJourneys(db: pg.Client, plan: DayPlan): Promise<Journey[]> {
  const { rows } = await db.query<Journey>(
    `SELECT t.id, t.is_copy AS "isCopy", t.status <> 'FLAGGED' AS settled, a.crossed,
            EXTRACT(HOUR FROM t.created_at AT TIME ZONE 'America/Sao_Paulo')::int AS hour,
            a.started::text, a.finished::text
       FROM transactions t
       JOIN (SELECT entity_id, bool_or(action = 'IN_TRANSIT') AS crossed,
                    MAX(at) FILTER (WHERE action = 'CREATED') AS started,
                    MAX(at) FILTER (WHERE action = 'SETTLED'
                                       OR new_state->>'status' = 'FLAGGED') AS finished
               FROM (SELECT *, pg_xact_commit_timestamp(xmin) AS at FROM audit_logs) l
              GROUP BY entity_id) a ON a.entity_id = t.id
      WHERE t.created_at >= $1`,
    [plan.start],
  );
  return rows;
}

/** Uma linha do balanço, em centavos. */
export interface BalanceLine {
  account: string;
  opening: number;
  credits: number;
  debits: number;
  closing: number;
}

/** Balanço do dia por tipo de conta: quanto havia na véspera, o que entrou, o que saiu, o que ficou. */
export async function closeBooks(db: pg.Client, plan: DayPlan): Promise<BalanceLine[]> {
  const { rows } = await db.query<Record<keyof BalanceLine, string>>(
    `SELECT a.account_type AS account,
            COALESCE(SUM(l.change) FILTER (WHERE t.created_at < $1), 0) AS opening,
            COALESCE(SUM(l.change) FILTER (WHERE t.created_at >= $1 AND l.change > 0), 0) AS credits,
            COALESCE(-SUM(l.change) FILTER (WHERE t.created_at >= $1 AND l.change < 0), 0) AS debits,
            SUM(l.change) AS closing
       FROM (SELECT transaction_id, account_id,
                    CASE entry_type WHEN 'CREDIT' THEN amount_cents ELSE -amount_cents END AS change
               FROM ledger_entries) l
       JOIN accounts a ON a.id = l.account_id
       JOIN transactions t ON t.id = l.transaction_id
      GROUP BY 1 ORDER BY 1`,
    [plan.start],
  );
  return rows.map(({ account, ...amounts }) => ({
    account,
    opening: Number(amounts.opening),
    credits: Number(amounts.credits),
    debits: Number(amounts.debits),
    closing: Number(amounts.closing),
  }));
}

/** Quantidade e valor de cada tipo de operação do dia. */
export async function summarizeMovement(
  db: pg.Client,
  plan: DayPlan,
): Promise<{ type: string; count: number; cents: number; held: number; heldCents: number }[]> {
  const { rows } = await db.query(
    `SELECT type, COUNT(*)::int AS count, SUM(amount_cents)::float8 AS cents,
            (COUNT(*) FILTER (WHERE status = 'FLAGGED'))::int AS held,
            COALESCE(SUM(amount_cents) FILTER (WHERE status = 'FLAGGED'), 0)::float8 AS "heldCents"
       FROM transactions WHERE created_at >= $1 AND NOT is_copy GROUP BY type ORDER BY 2 DESC`,
    [plan.start],
  );
  return rows;
}

/** Conferências próprias do fechamento, além das que valem para qualquer simulação. */
export async function verifyClosing(
  db: pg.Client,
  plan: DayPlan,
  totals: DayTotals,
  books: BalanceLine[],
): Promise<Check[]> {
  const one = async (sql: string, params: unknown[] = []) =>
    (await db.query<Record<string, string>>(sql, params)).rows[0]!;

  const arrived = await one(
    `SELECT COUNT(*) AS saved FROM transactions
      WHERE created_at >= $1 AND type <> 'REFUND' AND NOT is_copy`,
    [plan.start],
  );

  // Refaz o dia de cada conta só pelas transações, sem olhar o ledger nem o saldo gravado.
  const accounts = await one(
    `WITH posted AS (
       SELECT *, CASE WHEN type = 'PURCHASE' OR type = 'REFUND' AND original_type = 'PURCHASE'
                      THEN ROUND(amount_cents * 0.0299) ELSE 0 END AS fee
         FROM (SELECT t.*, o.type AS original_type
                 FROM transactions t
                 LEFT JOIN transactions o ON o.id = t.original_transaction_id
                WHERE t.status IN ('SETTLED', 'REFUNDED')) p
     ), changes AS (
       SELECT account_id,
              CASE type WHEN 'DEPOSIT' THEN amount_cents
                        WHEN 'REFUND' THEN fee - amount_cents
                        ELSE -amount_cents END AS change FROM posted
       UNION ALL
       SELECT counterparty_id,
              CASE type WHEN 'REFUND' THEN amount_cents ELSE amount_cents - fee END
         FROM posted WHERE type <> 'DEPOSIT'
     )
     SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE b.available_cents + b.held_cents = COALESCE(c.balance, 0)) AS matching
       FROM account_balances b
       LEFT JOIN (SELECT account_id, SUM(change) AS balance FROM changes GROUP BY 1) c
              USING (account_id)`,
  );

  const refunds = await one(
    `SELECT COUNT(*) AS unbalanced
       FROM (SELECT r.id, l.account_id
               FROM transactions r
               JOIN ledger_entries l ON l.transaction_id IN (r.id, r.original_transaction_id)
              WHERE r.type = 'REFUND'
              GROUP BY 1, 2
             HAVING SUM(CASE l.entry_type WHEN 'CREDIT' THEN l.amount_cents
                                          ELSE -l.amount_cents END) <> 0) u`,
  );
  const saved = await one(
    'SELECT SUM(available_cents + held_cents) AS total FROM account_balances',
  );
  const closingOf = (account: string) =>
    books.find((line) => line.account === account)?.closing ?? 0;

  return [
    equal(
      'Operações planejadas para o dia, gravadas ou recusadas',
      Number(arrived.saved) + totals.refused,
      plan.payments + plan.salaries,
    ),
    equal('Contas que fecham refazendo o dia pelas transações', accounts.matching, accounts.total),
    equal('Estornos que não zeram a operação original', refunds.unbalanced, 0),
    // Em uma divisão, falta o que ela mandou às outras e sobra o que veio delas.
    equal(
      'Dinheiro no caixa igual ao de clientes, lojas e tarifas (centavos)',
      Number(saved.total) + closingOf('PLATFORM_FEE') + closingOf('IN_TRANSIT'),
      -closingOf('BANK_CASH'),
    ),
  ];
}
