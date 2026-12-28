import { randomUUID } from 'node:crypto';
import kafkaClient, { type KafkaJS } from '@confluentinc/kafka-javascript';
import type { RiskReason, TransactionType } from '@payments/shared';
import pg from 'pg';
import { ADMIN_DATABASE_URL, TEST_ENV } from './stack.js';

/** Acesso de administrador, para preparar dados e conferir o que foi gravado. */
export const admin = new pg.Pool({ connectionString: ADMIN_DATABASE_URL, max: 3 });
admin.on('error', () => {}); // há testes que derrubam o banco

/** O cliente já nasce com R$ 1 milhão, para que o saldo só interfira nos testes que tratam dele. */
export async function createAccount(
  type: 'CUSTOMER' | 'MERCHANT',
  overrides: {
    id?: string;
    status?: string;
    currency?: string;
    balance?: number;
    db?: pg.Pool;
  } = {},
): Promise<string> {
  const { id = randomUUID(), db = admin } = overrides;
  await db.query(
    'INSERT INTO accounts (id, external_ref, account_type, status, currency) VALUES ($1, $2, $3, $4, $5)',
    [id, id, type, overrides.status ?? 'ACTIVE', overrides.currency ?? 'BRL'],
  );
  const balance = overrides.balance ?? (type === 'CUSTOMER' ? 100_000_000 : 0);
  await db.query('UPDATE account_balances SET available_cents = $2 WHERE account_id = $1', [
    id,
    balance,
  ]);
  return id;
}

/** Saldo no formato "disponível + reservado". */
export async function balanceOf(account: string, db = admin): Promise<string> {
  const { rows } = await db.query(
    'SELECT available_cents, held_cents FROM account_balances WHERE account_id = $1',
    [account],
  );
  return `${rows[0].available_cents} + ${rows[0].held_cents}`;
}

export interface TestTransaction {
  id: string;
  account: string;
  createdAt: Date;
}

/** Grava uma transação direto no banco, com a reserva do saldo, sem passar pela Transaction API. */
export async function insertTransaction(
  account: string,
  counterparty: string | null,
  {
    type = 'PURCHASE' as TransactionType,
    original = null as string | null,
    amount = 10_000,
    status = 'PENDING',
    createdAt = new Date(),
    riskScore = null as number | null,
    riskReasons = [] as RiskReason[],
  } = {},
): Promise<TestTransaction> {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO transactions
       (id, type, account_id, counterparty_id, original_transaction_id, amount_cents,
        payment_token, status, created_at, risk_score, risk_reasons)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      id,
      type,
      account,
      counterparty,
      original,
      amount,
      type === 'PURCHASE' ? 'tok_teste_12345678' : null,
      status,
      createdAt,
      riskScore,
      JSON.stringify(riskReasons),
    ],
  );
  if (type !== 'DEPOSIT' && ['PENDING', 'FLAGGED', 'APPROVED'].includes(status)) {
    await admin.query(
      `UPDATE account_balances
          SET available_cents = available_cents - $2, held_cents = held_cents + $2
        WHERE account_id = $1`,
      [account, amount],
    );
  }
  return { id, account, createdAt };
}

/** Evento sobre uma transação, com um event_id novo a cada chamada. */
export function transactionEvent(type: string, { id, createdAt }: TestTransaction) {
  return {
    event_id: randomUUID(),
    event_type: type,
    event_version: '1.0',
    trace_id: 'trace-teste',
    occurred_at: createdAt.toISOString(),
    payload: { transaction_id: id, created_at: createdAt.toISOString() },
  };
}

export async function countOf(sql: string, params: unknown[], db = admin): Promise<number> {
  const { rows } = await db.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM ${sql}`,
    params,
  );
  return rows[0]!.count;
}

export const kafka = new kafkaClient.KafkaJS.Kafka({
  kafkaJS: { brokers: [TEST_ENV.KAFKA_BROKERS], logLevel: kafkaClient.KafkaJS.logLevel.NOTHING },
});

export interface ReceivedMessage {
  topic: string;
  partition: number;
  key: string;
  value: string;
  headers: Record<string, string>;
}

/** Lê os tópicos desde o início e acumula o que chega em `messages`. */
export async function collect(...topics: string[]) {
  const messages: ReceivedMessage[] = [];
  const consumer: KafkaJS.Consumer = kafka.consumer({
    kafkaJS: { groupId: `teste-${randomUUID()}`, fromBeginning: true },
  });
  await consumer.connect();
  await consumer.subscribe({ topics });
  await consumer.run({
    eachMessage: async ({ topic, partition, message }) => {
      const headers = Object.entries(message.headers ?? {}).map(([k, v]) => [k, String(v)]);
      messages.push({
        topic,
        partition,
        key: String(message.key),
        value: String(message.value),
        headers: Object.fromEntries(headers) as Record<string, string>,
      });
    },
  });
  return { messages, stop: () => consumer.disconnect() };
}
