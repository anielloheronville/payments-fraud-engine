import { setTimeout as sleep } from 'node:timers/promises';
import type { Shard } from '@payments/shared';
import type pg from 'pg';
import { accountId, createLoadTables, CUSTOMERS, MERCHANTS, saveOperations } from './load.ts';

/**
 * Movimento de compras e Pix em cada hora, da meia-noite às 23h, em proporção à média do dia. São
 * valores supostos: madrugada quase parada, pico no almoço e outro, menor, no fim da tarde.
 */
const HOURLY_ACTIVITY = [
  0.3, 0.15, 0.1, 0.1, 0.1, 0.2, 0.5, 0.9, 1.2, 1.3, 1.5, 2.2, 3.6, 2.6, 1.5, 1.4, 1.5, 1.9, 2.4,
  2.3, 1.8, 1.3, 0.8, 0.5,
];
const TOTAL_ACTIVITY = HOURLY_ACTIVITY.reduce((sum, activity) => sum + activity, 0);

/** A folha de pagamento cai toda entre 6h e 7h. */
const PAYROLL_HOUR = 6;
const PAYROLL_SHARE = 0.15;
const TICK_MS = 250;
const HOUR_MS = 3_600_000;

export interface DayPlan {
  /** Meia-noite do dia simulado. */
  start: Date;
  /** Quanto o dia dura de verdade. */
  durationMs: number;
  payments: number;
  salaries: number;
}

/** Contagem do que já aconteceu, atualizada enquanto o dia corre. */
export interface DayTotals {
  accepted: number;
  /** Compras e Pix sem saldo, que a API recusaria com INSUFFICIENT_FUNDS. */
  refused: number;
  salaries: number;
  refunds: number;
  /** Maior tempo entre a hora marcada de uma operação e a sua gravação. */
  worstDelayMs: number;
}

/** Movimento de cada divisão, que fica com uma parte igual do total. */
export function planDay(
  start: Date,
  minutes: number,
  ratePerSecond: number,
  shards: number,
): DayPlan {
  const total = Math.round((minutes * 60 * ratePerSecond) / shards);
  const customers = Math.round((CUSTOMERS / shards) * 0.95); // as divisões não são idênticas
  const salaries = Math.min(customers, Math.round(total * PAYROLL_SHARE)); // um por cliente
  return { start, durationMs: minutes * 60_000, payments: total - salaries, salaries };
}

/** Compras que serão estornadas, separadas pela divisão da loja: é ela que faz o estorno. */
export type Refundable = { id: string; created_at: Date }[][];

/** Compras e Pix que já chegaram em um momento do dia, de 0 (meia-noite) a 1 (fim do dia). */
function paymentsUntil(plan: DayPlan, moment: number): number {
  const hour = moment * 24;
  const activity = HOURLY_ACTIVITY.reduce(
    (sum, value, index) => sum + value * Math.min(1, Math.max(0, hour - index)),
    0,
  );
  return Math.round((plan.payments * activity) / TOTAL_ACTIVITY);
}

function salariesUntil(plan: DayPlan, moment: number): number {
  return Math.round(plan.salaries * Math.min(1, Math.max(0, moment * 24 - PAYROLL_HOUR)));
}

/**
 * Faz as operações chegarem no ritmo do relógio, e não no ritmo que o sistema aguenta: se os
 * serviços não acompanharem um pico, a fila cresce, como em um banco de verdade.
 *
 * A cada 250 ms grava o que chegou desde a última vez. `created_at` é o horário simulado, porque
 * as regras de fraude contam os últimos 5 minutos do cliente, e não os do relógio da parede.
 */
export async function runDay(
  db: pg.Client,
  shard: Shard,
  refundable: Refundable,
  plan: DayPlan,
  startedAt: number,
  totals: DayTotals,
): Promise<void> {
  const payers = await createLoadTables(db, shard);
  const at = (moment: number) => new Date(plan.start.getTime() + moment * 24 * HOUR_MS);

  let from = 0;
  while (from < 1) {
    const nextTick = startedAt + from * plan.durationMs + TICK_MS;
    await sleep(Math.max(0, nextTick - performance.now()));
    const to = Math.min(1, (performance.now() - startedAt) / plan.durationMs);
    const period = [at(from), at(to)];

    await db.query('BEGIN');
    await drawPayments(db, payers, paymentsUntil(plan, from), paymentsUntil(plan, to), period);
    await drawSalaries(db, payers, salariesUntil(plan, from), salariesUntil(plan, to), period);
    const waiting = refundable[shard.id - 1]!;
    const isDue = ({ created_at }: { created_at: Date }) => +created_at <= +at(to) - HOUR_MS;
    const due = waiting.filter(isDue);
    refundable[shard.id - 1] = waiting.filter((purchase) => !isDue(purchase));
    await drawRefunds(db, due, at(to));

    const refused = await refuseWithoutFunds(db);
    const { rows: purchases } = await db.query<{ id: string; created_at: Date; shop: string }>(
      `SELECT id, created_at, counterparty_id AS shop FROM operations
        WHERE type = 'PURCHASE' AND i % 100 = 50`, // 1% das compras é estornado uma hora depois
    );
    const { rows } = await db.query<Record<'accepted' | 'salaries' | 'refunds', number>>(
      `SELECT COUNT(*)::int AS accepted,
              (COUNT(*) FILTER (WHERE type = 'DEPOSIT'))::int AS salaries,
              (COUNT(*) FILTER (WHERE type = 'REFUND'))::int AS refunds
         FROM operations`,
    );
    await saveOperations(db);
    await db.query('COMMIT');
    for (const { shop, ...purchase } of purchases) {
      refundable[shard.shardOf(shop) - 1]!.push(purchase);
    }

    totals.accepted += rows[0]!.accepted;
    totals.salaries += rows[0]!.salaries;
    totals.refunds += rows[0]!.refunds;
    totals.refused += refused;
    const delay = performance.now() - (startedAt + from * plan.durationMs);
    totals.worstDelayMs = Math.max(totals.worstDelayMs, delay);
    from = to;
  }
}

/**
 * Compras em lojas e Pix entre clientes. A cada mil operações, 8 são um teste de cartões: compras
 * de poucos reais, em segundos, na mesma conta. Quem paga é desta divisão; quem recebe, de
 * qualquer uma.
 */
async function drawPayments(
  db: pg.Client,
  payers: number,
  first: number,
  end: number,
  period: Date[],
) {
  if (end === first) return;
  await db.query(
    `WITH drawn AS MATERIALIZED (
       SELECT i,
              gen_random_uuid() AS id,
              i % 1000 < 8 AS attack,
              random() < 0.45 AS is_purchase,
              floor(random() * $7::int)::int AS position,
              floor(random() * ($5::int - 1))::int AS distance,
              floor(random() * $6::int)::int AS merchant,
              random() AS r,
              random_normal() AS z,
              $3::timestamptz + ($4::timestamptz - $3::timestamptz)
                * ((i - $1 + 0.5) / ($2::int - $1::int)) AS created_at
         FROM generate_series($1::int, $2::int - 1) AS i
     ), priced AS (
       SELECT i, id, r, merchant, distance, date_trunc('milliseconds', created_at) AS created_at,
              CASE WHEN attack OR is_purchase THEN 'PURCHASE' ELSE 'PIX' END AS type,
              customer,
              CASE WHEN attack THEN 100 + floor(r * 400)::bigint
                   WHEN is_purchase THEN GREATEST(100, round(exp(ln(6000) + 1.1 * z)))::bigint
                   ELSE GREATEST(100, round(exp(ln(8000) + 1.3 * z)))::bigint
              END AS amount_cents
         FROM drawn d
         JOIN payers p ON p.position = CASE WHEN attack THEN i / 1000 * 7919 % $7::int
                                            ELSE d.position END
     )
     INSERT INTO operations (i, id, type, created_at, account_id, counterparty_id, amount_cents,
                             held_cents, payment_token, card_last4)
     SELECT i, id, type, created_at,
            ${accountId("'cliente-' || customer")},
            CASE type WHEN 'PURCHASE' THEN ${accountId("'loja-' || merchant")}
                      ELSE ${accountId("'cliente-' || (customer + 1 + distance) % $5::int")} END,
            amount_cents, amount_cents,
            CASE type WHEN 'PURCHASE' THEN 'tok_sim_' || md5(id::text) END,
            CASE type WHEN 'PURCHASE' THEN lpad(floor(r * 10000)::text, 4, '0') END
       FROM priced`,
    [first, end, ...period, CUSTOMERS, MERCHANTS, payers],
  );
}

async function drawSalaries(
  db: pg.Client,
  payers: number,
  first: number,
  end: number,
  period: Date[],
) {
  if (end === first) return;
  await db.query(
    `INSERT INTO operations (i, id, type, created_at, account_id, amount_cents, held_cents)
     SELECT i, gen_random_uuid(), 'DEPOSIT',
            date_trunc('milliseconds', $3::timestamptz + ($4::timestamptz - $3::timestamptz)
              * ((i - $1 + 0.5) / ($2::int - $1::int))),
            ${accountId("'cliente-' || customer")},
            GREATEST(165000, round(exp(ln(300000) + 0.5 * random_normal())))::bigint, 0
       FROM generate_series($1::int, $2::int - 1) AS i
       JOIN payers ON position = i * 7919 % $5::int -- 7919 é primo: não repete clientes`,
    [first, end, ...period, payers],
  );
}

/** Estorna o que já foi liquidado; o resto (compra em análise ou ainda na fila) fica como está. */
async function drawRefunds(db: pg.Client, purchases: { id: string; created_at: Date }[], at: Date) {
  if (purchases.length === 0) return;
  await db.query(
    `INSERT INTO operations (i, id, type, created_at, account_id, counterparty_id, original_id,
                             original_created_at, amount_cents, held_cents)
     SELECT 0, gen_random_uuid(), 'REFUND',
            date_trunc('milliseconds', $3::timestamptz - INTERVAL '1 millisecond'),
            t.counterparty_id, t.account_id, t.id, t.created_at, t.amount_cents, l.amount_cents
       FROM unnest($1::uuid[], $2::timestamptz[]) AS p (id, created_at)
       JOIN transactions t ON t.id = p.id AND t.created_at = p.created_at
       JOIN ledger_entries l ON l.transaction_id = t.id AND l.account_id = t.counterparty_id
      WHERE t.status = 'SETTLED'`,
    [purchases.map(({ id }) => id), purchases.map(({ created_at }) => created_at), at],
  );
}

/**
 * Tira do lote o que a conta não consegue pagar e marca as transações que serão estornadas. Ler o
 * saldo sem travá-lo é seguro porque só este gerador gasta dinheiro: até a gravação, o disponível
 * só pode aumentar. Se isso deixasse de valer, o CHECK do banco recusaria o lote.
 */
async function refuseWithoutFunds(db: pg.Client): Promise<number> {
  const { rows } = await db.query<{ type: string }>(
    `DELETE FROM operations o
      USING (SELECT id, account_id, SUM(held_cents) OVER (PARTITION BY account_id
                                                          ORDER BY created_at, i, id) AS needed
               FROM operations WHERE held_cents > 0) s
       JOIN account_balances b USING (account_id)
      WHERE o.id = s.id AND s.needed > b.available_cents
      RETURNING o.type`,
  );
  await db.query(
    `WITH refunded AS (
       UPDATE transactions t SET status = 'REFUNDED', updated_at = NOW()
         FROM operations o
        WHERE o.type = 'REFUND' AND t.id = o.original_id AND t.created_at = o.original_created_at
       RETURNING t.id, o.id AS refund_id, o.ref
     )
     INSERT INTO audit_logs (entity_type, entity_id, action, actor_id, old_state, new_state)
     SELECT 'TRANSACTION', id, 'REFUNDED', 'simulator', '{"status": "SETTLED"}',
            jsonb_build_object('status', 'REFUNDED', 'refund_id', refund_id, 'trace_id', ref)
       FROM refunded`,
  );
  return rows.filter(({ type }) => type !== 'REFUND').length;
}
