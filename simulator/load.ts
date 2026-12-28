import { ACCOUNT_GROUPS, type Shard } from '@payments/shared';
import type pg from 'pg';

export const CUSTOMERS = 100_000;
export const MERCHANTS = 500;
/** Ritmo do tempo simulado: um milhão de operações equivale a cerca de 5h30 de movimento. */
export const OPERATIONS_PER_SECOND = 50;
const CHUNK = 10_000;

/**
 * Trecho de SQL com o id de uma conta, calculado a partir do nome. O MD5 sozinho não é um UUID
 * válido, e a API recusaria a conta: faltam a versão (3, a dos UUIDs feitos com MD5) e a variante.
 */
export const accountId = (name: string) =>
  `overlay(overlay(md5(${name}) PLACING '3' FROM 13) PLACING '8' FROM 17)::uuid`;

/** Trecho de SQL com a divisão que cuida de uma conta: o mesmo cálculo de shardOf. */
export const shardOfAccount = (id: string, { count }: Shard) =>
  `(floor(get_byte(decode(md5(${id}::text), 'hex'), 0) * ${count} / ${ACCOUNT_GROUPS}.0)::int + 1)`;

/**
 * Cria as contas e o depósito inicial de cada cliente da divisão, já liquidado no ledger e datado
 * de um minuto antes de a simulação começar. Com `spread`, os saldos variam em torno de
 * `balanceCents`: metade dos clientes fica abaixo dele e metade acima.
 *
 * As contas das outras divisões entram só como referência, sem saldo, como se já fossem
 * conhecidas.
 */
export async function createAccounts(
  db: pg.Client,
  shard: Shard,
  { before, balanceCents, spread = 0 }: { before: Date; balanceCents: number; spread?: number },
): Promise<void> {
  await db.query(
    `INSERT INTO accounts (id, external_ref, account_type, is_local)
     SELECT id, name, type, ${shardOfAccount('id', shard)} = ${shard.id}
       FROM (SELECT 'cliente-' || n AS name, 'CUSTOMER' AS type FROM generate_series(0, $1 - 1) n
             UNION ALL
             SELECT 'loja-' || n, 'MERCHANT' FROM generate_series(0, $2 - 1) n) a
      CROSS JOIN LATERAL (SELECT ${accountId('name')} AS id) i`,
    [CUSTOMERS, MERCHANTS],
  );
  await db.query(
    `WITH cash AS (
       INSERT INTO accounts (external_ref, account_type)
       VALUES ('bank-cash-BRL', 'BANK_CASH') RETURNING id
     ), deposits AS (
       INSERT INTO transactions (type, account_id, amount_cents, status, created_at)
       SELECT 'DEPOSIT', id, GREATEST(1, round($1::bigint * exp($2::float8 * random_normal())))::bigint,
              'SETTLED', date_trunc('milliseconds', $3::timestamptz - INTERVAL '1 minute')
         FROM accounts WHERE account_type = 'CUSTOMER' AND is_local
       RETURNING id, account_id, amount_cents
     ), posted AS (
       INSERT INTO ledger_entries (transaction_id, account_id, entry_type, amount_cents)
       SELECT d.id, cash.id, 'DEBIT', d.amount_cents FROM deposits d CROSS JOIN cash
       UNION ALL
       SELECT id, account_id, 'CREDIT', amount_cents FROM deposits
     )
     UPDATE account_balances b SET available_cents = d.amount_cents
       FROM deposits d WHERE b.account_id = d.account_id`,
    [balanceCents, spread, before],
  );
  await db.query('ANALYZE accounts, account_balances, transactions, ledger_entries');
}

/**
 * Prepara as tabelas temporárias do gerador: `operations`, onde cada lote é sorteado antes de ser
 * gravado por saveOperations, e `payers`, com os clientes desta divisão, que são quem paga.
 * Devolve quantos são.
 */
export async function createLoadTables(db: pg.Client, shard: Shard): Promise<number> {
  await db.query(
    `CREATE TEMP TABLE payers AS
     SELECT (row_number() OVER (ORDER BY customer))::int - 1 AS position, customer
       FROM (SELECT split_part(external_ref, '-', 2)::int AS customer
               FROM accounts WHERE account_type = 'CUSTOMER' AND is_local) c`,
  );
  await db.query('ALTER TABLE payers ADD PRIMARY KEY (position)');
  await db.query('ANALYZE payers');
  const prefix = shard.count === 1 ? '' : `${shard.id}-`; // cada divisão tem a sua numeração
  await db.query(
    `CREATE TEMP TABLE operations (
       i INT, id UUID, type TEXT, created_at TIMESTAMPTZ, account_id UUID, counterparty_id UUID,
       original_id UUID, original_created_at TIMESTAMPTZ, amount_cents BIGINT,
       -- Quanto sai do saldo. No estorno de uma compra, a loja só devolve o que recebeu.
       held_cents BIGINT, payment_token TEXT, card_last4 TEXT,
       ref TEXT GENERATED ALWAYS AS (lower(type) || '-${prefix}' || i::text) STORED,
       -- Depósito e estorno não passam pela análise de risco e já nascem aprovados.
       status TEXT GENERATED ALWAYS AS (
         CASE WHEN type IN ('DEPOSIT', 'REFUND') THEN 'APPROVED' ELSE 'PENDING' END) STORED
     ) ON COMMIT DELETE ROWS`,
  );
  const { rows } = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM payers');
  return rows[0]!.count;
}

/**
 * Grava as operações sorteadas com o mesmo efeito que teriam na Transaction API: transação, chave
 * de idempotência, auditoria, evento no outbox e reserva do saldo. Roda na transação SQL de quem
 * chama.
 */
export async function saveOperations(db: pg.Client): Promise<void> {
  await db.query(
    `WITH saved_transactions AS (
       INSERT INTO transactions
         (id, type, account_id, counterparty_id, original_transaction_id, amount_cents,
          payment_token, card_brand, card_last4, card_bin, status, created_at, updated_at)
       SELECT id, type, account_id, counterparty_id, original_id, amount_cents, payment_token,
              CASE type WHEN 'PURCHASE' THEN 'visa' END, card_last4,
              CASE type WHEN 'PURCHASE' THEN '411111' END, status, created_at, created_at
         FROM operations ORDER BY created_at, i
     ), saved_keys AS (
       INSERT INTO idempotency_keys
         (account_id, idempotency_key, request_hash, transaction_id, transaction_created_at)
       SELECT CASE type WHEN 'PURCHASE' THEN counterparty_id ELSE account_id END, ref,
              md5(id::text) || md5(ref), id, created_at
         FROM operations WHERE type <> 'REFUND'
     ), saved_audit AS (
       INSERT INTO audit_logs (entity_type, entity_id, action, actor_id, new_state)
       SELECT 'TRANSACTION', id, 'CREATED', 'simulator',
              jsonb_build_object('status', status, 'trace_id', ref)
         FROM operations
     )
     INSERT INTO outbox_events (topic, message_key, event_type, event_version, trace_id, payload)
     SELECT CASE status WHEN 'APPROVED' THEN 'payments.transactions.approved.v1'
                        ELSE 'payments.transactions.created.v1' END,
            account_id::text,
            CASE status WHEN 'APPROVED' THEN 'TRANSACTION_APPROVED' ELSE 'TRANSACTION_CREATED' END,
            '1.1', ref,
            jsonb_build_object(
              'transaction_id', id, 'type', type, 'account_id', account_id,
              'counterparty_id', counterparty_id, 'amount_cents', amount_cents, 'currency', 'BRL',
              'created_at',
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
            || CASE type WHEN 'PURCHASE' THEN jsonb_build_object('merchant_id', counterparty_id)
                         ELSE '{}' END
            || CASE status
                 WHEN 'APPROVED' THEN jsonb_build_object(
                   'risk_score', NULL, 'risk_reasons', '[]'::jsonb, 'decided_by', 'simulator')
                 ELSE jsonb_build_object(
                   'idempotency_key', ref, 'payment_token', payment_token,
                   'card_brand', CASE type WHEN 'PURCHASE' THEN 'visa' END,
                   'card_last4', card_last4,
                   'card_bin', CASE type WHEN 'PURCHASE' THEN '411111' END,
                   'client_ip_hash', NULL) END
       FROM operations ORDER BY created_at, i`,
  );
  // Por último e na ordem do ledger, para que um não espere pelo outro em círculo nem fique
  // parado enquanto o resto do lote é gravado.
  await db.query(
    `WITH totals AS (
       SELECT account_id, SUM(held_cents) AS total
         FROM operations WHERE held_cents > 0 GROUP BY 1
     ), locked AS MATERIALIZED (
       SELECT account_id, total FROM account_balances JOIN totals USING (account_id)
        ORDER BY account_id FOR NO KEY UPDATE OF account_balances
     )
     UPDATE account_balances b
        SET available_cents = b.available_cents - l.total, held_cents = b.held_cents + l.total
       FROM locked l WHERE b.account_id = l.account_id`,
  );
}

/**
 * Gera compras em lotes, o mais rápido que o banco aceitar.
 *
 * A maior parte é compra comum, com valores concentrados perto de R$ 120. A cada mil operações,
 * uma conta sofre um ataque de 13 compras em 20 segundos, alternando entre três cenários: teste
 * de cartões (valores mínimos), valor alto dividido em partes e nenhum ataque.
 *
 * Os lojistas são de todas as divisões: com duas, metade das compras atravessa de uma para a outra.
 */
export async function generateLoad(
  db: pg.Client,
  shard: Shard,
  count: number,
  start: Date,
  onProgress: (generated: number) => void,
): Promise<void> {
  await db.query('SELECT setseed($1)', [0.42 / shard.id]);
  const payers = await createLoadTables(db, shard);

  for (let from = 0; from < count; from += CHUNK) {
    const to = Math.min(from + CHUNK, count) - 1;
    await db.query('BEGIN');
    await db.query(
      `WITH drawn AS MATERIALIZED (
         SELECT i,
                gen_random_uuid() AS id,
                CASE WHEN i % 80 = 0 AND i / 1000 % 3 < 2 THEN i / 1000 % 3 END AS attack,
                floor(random() * $4::int)::int AS position,
                floor(random() * $5::int)::int AS merchant,
                random() AS r,
                random_normal() AS z,
                $3::timestamptz + make_interval(secs => i / $6::float8) AS created_at
           FROM generate_series($1::int, $2::int) AS i
       ), priced AS (
         SELECT d.*, p.customer,
                CASE attack
                  WHEN 0 THEN 100 + floor(r * 400)::bigint
                  WHEN 1 THEN 250000 + floor(r * 200000)::bigint
                  ELSE GREATEST(100, round(exp(ln(12000) + 1.3 * z)))::bigint
                END AS amount_cents
           FROM drawn d
           JOIN payers p ON p.position = CASE WHEN attack IS NULL THEN d.position
                                              ELSE i / 1000 * 7919 % $4::int END
       )
       INSERT INTO operations (i, id, type, created_at, account_id, counterparty_id, amount_cents,
                               held_cents, payment_token, card_last4)
         SELECT i, id, 'PURCHASE', date_trunc('milliseconds', created_at),
                ${accountId("'cliente-' || customer")},
                ${accountId("'loja-' || merchant")},
                amount_cents, amount_cents,
                'tok_sim_' || md5(id::text),
                lpad(floor(r * 10000)::text, 4, '0')
           FROM priced`,
      [from, to, start, payers, MERCHANTS, OPERATIONS_PER_SECOND / shard.count],
    );
    await saveOperations(db);
    await db.query('COMMIT');
    onProgress(to + 1);
  }
}
