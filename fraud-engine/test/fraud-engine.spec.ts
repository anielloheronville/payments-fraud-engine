import { randomUUID } from 'node:crypto';
import type { KafkaJS } from '@confluentinc/kafka-javascript';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { TOPICS, type TransactionType } from '@payments/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { compose } from '../../test/stack.js';
import {
  admin,
  collect,
  countOf,
  createAccount,
  insertTransaction as insertPending,
  kafka,
  type TestTransaction,
  transactionEvent,
} from '../../test/support.js';
import { AppModule } from '../src/app.module.js';
import { FraudService } from '../src/fraud.service.js';

let engine: INestApplicationContext;
let producer: KafkaJS.Producer;
let deadLetters: Awaited<ReturnType<typeof collect>>;
let merchant: string;

beforeAll(async () => {
  engine = await NestFactory.createApplicationContext(AppModule, { logger: false });
  producer = kafka.producer();
  await producer.connect();
  deadLetters = await collect(TOPICS.deadLetter);
  merchant = await createAccount('MERCHANT');
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await engine?.close();
  await producer?.disconnect();
  await deadLetters?.stop();
  await admin.end();
});

type Transaction = TestTransaction;
const insertTransaction = (account: string, options: { amount?: number; createdAt?: Date } = {}) =>
  insertPending(account, merchant, options);
const createdEvent = (transaction: Transaction) =>
  transactionEvent('TRANSACTION_CREATED', transaction);

async function publish(key: string, value: object | string): Promise<void> {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  await producer.send({ topic: TOPICS.created, messages: [{ key, value: text }] });
}

async function read(transaction: Transaction) {
  const { rows } = await admin.query(
    'SELECT status, risk_score, risk_reasons FROM transactions WHERE id = $1',
    [transaction.id],
  );
  return rows[0];
}

const waitForStatus = (transaction: Transaction, status: string, timeout = 30_000) =>
  vi.waitFor(async () => expect((await read(transaction)).status).toBe(status), timeout);
const outboxOf = async (transaction: Transaction) => {
  const { rows } = await admin.query(
    `SELECT * FROM outbox_events WHERE payload->>'transaction_id' = $1`,
    [transaction.id],
  );
  return rows;
};
const deadLettersOf = (key: string) => deadLetters.messages.filter((m) => m.key === key);
const isProcessed = (eventId: string) =>
  countOf(`processed_events WHERE consumer_group = 'fraud-engine' AND event_id = $1`, [eventId]);

describe('decisão', () => {
  it('aprova uma transação comum e gera auditoria e evento', async () => {
    const transaction = await insertTransaction(await createAccount('CUSTOMER'));
    await publish(transaction.account, createdEvent(transaction));

    await waitForStatus(transaction, 'APPROVED');
    expect(await read(transaction)).toMatchObject({ risk_score: 0, risk_reasons: [] });
    expect(await outboxOf(transaction)).toMatchObject([
      {
        topic: TOPICS.approved,
        message_key: transaction.account,
        event_type: 'TRANSACTION_APPROVED',
        trace_id: 'trace-teste',
        payload: {
          transaction_id: transaction.id,
          type: 'PURCHASE',
          account_id: transaction.account,
          counterparty_id: merchant,
          merchant_id: merchant,
          amount_cents: 10_000,
          currency: 'BRL',
          created_at: transaction.createdAt.toISOString(),
          risk_score: 0,
          risk_reasons: [],
          decided_by: 'fraud-engine',
        },
      },
    ]);
    const { rows } = await admin.query('SELECT * FROM audit_logs WHERE entity_id = $1', [
      transaction.id,
    ]);
    expect(rows).toMatchObject([
      {
        action: 'RISK_ASSESSED',
        actor_id: 'fraud-engine',
        old_state: { status: 'PENDING' },
        new_state: { status: 'APPROVED', risk_score: 0 },
      },
    ]);
  });

  it('marca valor alto para revisão', async () => {
    const transaction = await insertTransaction(await createAccount('CUSTOMER'), {
      amount: 500_001,
    });
    await publish(transaction.account, createdEvent(transaction));

    await waitForStatus(transaction, 'FLAGGED');
    expect(await read(transaction)).toMatchObject({
      risk_score: 50,
      risk_reasons: [{ rule: 'HIGH_AMOUNT', points: 50, observed: 500_001, limit: 500_000 }],
    });
    expect(await outboxOf(transaction)).toMatchObject([
      { topic: TOPICS.flagged, event_type: 'TRANSACTION_FLAGGED' },
    ]);
  });

  it('soma compras e Pix, mas não depósitos nem estornos', async () => {
    const account = await createAccount('CUSTOMER');
    const spend = (type: TransactionType) => insertPending(account, merchant, { type });
    for (let i = 0; i < 4; i += 1) {
      await insertPending(account, null, { type: 'DEPOSIT', status: 'SETTLED', amount: 900_000 });
      await insertPending(account, merchant, {
        type: 'REFUND',
        status: 'SETTLED',
        original: randomUUID(),
      });
    }
    const spent = [];
    for (const type of ['PIX', 'PURCHASE', 'PIX', 'PURCHASE', 'PIX', 'PIX'] as const) {
      spent.push(await spend(type));
    }
    await publish(account, createdEvent(spent[4]!));
    await publish(account, createdEvent(spent[5]!));

    await waitForStatus(spent[4]!, 'APPROVED');
    await waitForStatus(spent[5]!, 'FLAGGED');
    expect((await read(spent[5]!)).risk_reasons).toMatchObject([
      { rule: 'VELOCITY_COUNT', observed: 6 },
    ]);
  });

  it('conta só as compras da janela, mesmo avaliando com atraso', async () => {
    const account = await createAccount('CUSTOMER');
    const base = Date.now() - 60 * 60_000; // uma hora atrás, como em uma fila acumulada
    const at = (seconds: number) =>
      insertTransaction(account, { createdAt: new Date(base + seconds * 1000) });
    await at(-301); // fora da janela de 5 minutos da sexta compra
    const burst = [];
    for (let i = 0; i < 7; i += 1) burst.push(await at(i));

    // A quinta está no limite; a sexta o ultrapassa. Todas já estão no banco nesse momento.
    await publish(account, createdEvent(burst[4]!));
    await publish(account, createdEvent(burst[5]!));
    await waitForStatus(burst[4]!, 'APPROVED');
    await waitForStatus(burst[5]!, 'FLAGGED');
    expect((await read(burst[5]!)).risk_reasons).toEqual([
      { rule: 'VELOCITY_COUNT', points: 60, observed: 6, limit: 5 },
    ]);
  });
});

describe('idempotência', () => {
  it('ignora o mesmo evento entregue de novo', async () => {
    const transaction = await insertTransaction(await createAccount('CUSTOMER'));
    const event = createdEvent(transaction);
    const next = await insertTransaction(transaction.account);
    await publish(transaction.account, event);
    await publish(transaction.account, event);
    await publish(transaction.account, event);
    await publish(transaction.account, createdEvent(next)); // mesma partição: sai por último

    await waitForStatus(next, 'APPROVED');
    expect(await outboxOf(transaction)).toHaveLength(1);
    expect(await countOf('audit_logs WHERE entity_id = $1', [transaction.id])).toBe(1);
  });

  it('não decide duas vezes a mesma transação, mesmo com outro event_id', async () => {
    const transaction = await insertTransaction(await createAccount('CUSTOMER'));
    const second = createdEvent(transaction);
    await publish(transaction.account, createdEvent(transaction));
    await publish(transaction.account, second);

    await vi.waitFor(async () => expect(await isProcessed(second.event_id)).toBe(1), 30_000);
    expect(await outboxOf(transaction)).toHaveLength(1);
  });
});

describe('falhas', () => {
  it('manda mensagem inválida para a DLQ sem travar as seguintes', async () => {
    const transaction = await insertTransaction(await createAccount('CUSTOMER'));
    const invalid = `{"cartao": "4111111111111111", ${randomUUID()}`;
    await publish(transaction.account, invalid);
    await publish(transaction.account, createdEvent(transaction));

    await waitForStatus(transaction, 'APPROVED');
    await vi.waitFor(() => expect(deadLettersOf(transaction.account)).toHaveLength(1), 30_000);
    const [dead] = deadLettersOf(transaction.account);
    expect(dead!.value).toBe(invalid);
    expect(dead!.headers).toEqual({
      'x-original-topic': TOPICS.created,
      'x-original-partition': expect.stringMatching(/^\d$/),
      'x-original-offset': expect.stringMatching(/^\d+$/),
      'x-original-key': transaction.account,
      'x-consumer-group': 'fraud-engine',
      'x-error-message': 'A mensagem não é um JSON válido',
      'x-retry-count': '0',
      'x-failed-at': expect.any(String),
    });
  });

  it.each([
    ['transação inexistente', {}, 'Transação do evento não existe no banco'],
    ['versão desconhecida', { event_version: '2.0' }, 'Tipo ou versão de evento não suportado'],
    ['tipo desconhecido', { event_type: 'OUTRO' }, 'Tipo ou versão de evento não suportado'],
    ['sem transaction_id', { payload: {} }, 'payload.transaction_id inválido'],
  ])('manda para a DLQ na hora: %s', async (_, overrides, message) => {
    const event = {
      ...createdEvent({ id: randomUUID(), account: 'x', createdAt: new Date() }),
      ...overrides,
    };
    await publish('x', event);
    await vi.waitFor(() => expect(deadLettersOf(event.event_id)).toHaveLength(1), 30_000);
    expect(deadLettersOf(event.event_id)[0]!.headers).toMatchObject({
      'x-error-message': message,
      'x-retry-count': '0',
    });
    expect(await isProcessed(event.event_id)).toBe(0);
  });

  /** Faz o processamento de uma transação falhar nas primeiras `times` tentativas. */
  function failFor(transaction: Transaction, times: number) {
    const service = engine.get(FraudService);
    const original = service.handle.bind(service);
    let failures = 0;
    vi.spyOn(service, 'handle').mockImplementation(async (client, events) => {
      const result = await original(client, events); // a falha vem depois das gravações
      const affected = events.some((event) => event.payload.transaction_id === transaction.id);
      if (affected && failures < times) {
        failures += 1;
        throw new Error('falha simulada');
      }
      return result;
    });
  }

  it('se recupera de um erro passageiro, sem gravar nada em dobro', async () => {
    const transaction = await insertTransaction(await createAccount('CUSTOMER'));
    const event = createdEvent(transaction);
    failFor(transaction, 2);
    await publish(transaction.account, event);

    await waitForStatus(transaction, 'APPROVED');
    expect(await outboxOf(transaction)).toHaveLength(1);
    expect(deadLettersOf(event.event_id)).toHaveLength(0);
  });

  it('desiste após 3 novas tentativas, e a mensagem da DLQ pode ser reprocessada', async () => {
    const transaction = await insertTransaction(await createAccount('CUSTOMER'));
    const event = createdEvent(transaction);
    failFor(transaction, 4); // a tentativa original e as 3 seguintes
    await publish(transaction.account, event);

    await vi.waitFor(() => expect(deadLettersOf(event.event_id)).toHaveLength(1), 30_000);
    const [dead] = deadLettersOf(event.event_id);
    expect(dead!.headers).toMatchObject({
      'x-error-message': 'falha simulada',
      'x-retry-count': '3',
    });
    expect((await read(transaction)).status).toBe('PENDING');
    expect(await outboxOf(transaction)).toHaveLength(0);

    await producer.send({
      topic: dead!.headers['x-original-topic']!,
      messages: [{ key: dead!.headers['x-original-key']!, value: dead!.value }],
    });
    await waitForStatus(transaction, 'APPROVED');
  });

  it('isola a mensagem ruim de um lote e processa todas as outras', async () => {
    const handle = vi.spyOn(engine.get(FraudService), 'handle');
    const transactions = await Promise.all(
      Array.from({ length: 200 }, async () => insertTransaction(await createAccount('CUSTOMER'))),
    );
    const key = randomUUID(); // uma só chave, para caírem todas na mesma partição
    const events = transactions.map((transaction) => createdEvent(transaction));
    const missing = createdEvent({ id: randomUUID(), account: 'x', createdAt: new Date() });
    const values = events.map((event) => JSON.stringify(event));
    values.splice(150, 0, JSON.stringify(missing));
    values.splice(50, 0, values[10]!); // repetida dentro do próprio lote

    await producer.send({
      topic: TOPICS.created,
      messages: values.map((value) => ({ key, value })),
    });

    await waitForStatus(transactions.at(-1)!, 'APPROVED');
    await vi.waitFor(() => expect(deadLettersOf(missing.event_id)).toHaveLength(1), 30_000);
    const ids = transactions.map((transaction) => transaction.id);
    expect(await countOf(`transactions WHERE id = ANY($1) AND status = 'APPROVED'`, [ids])).toBe(
      200,
    );
    expect(await countOf(`outbox_events WHERE payload->>'transaction_id' = ANY($1)`, [ids])).toBe(
      200,
    );
    expect(handle.mock.calls.some(([, batch]) => batch.length > 1)).toBe(true);
  });

  it('com o banco fora do ar, espera por ele em vez de usar a DLQ', async () => {
    const transactions: Transaction[] = [];
    for (let i = 0; i < 5; i += 1) {
      transactions.push(await insertTransaction(await createAccount('CUSTOMER')));
    }
    const before = deadLetters.messages.length;

    compose('stop', 'postgres');
    try {
      for (const transaction of transactions) {
        await publish(transaction.account, createdEvent(transaction));
      }
      // Mais que as 3 tentativas (7,5 s) que levariam uma mensagem comum à DLQ.
      await new Promise((resolve) => setTimeout(resolve, 9_000));
    } finally {
      compose('up', '-d', '--wait', 'postgres');
    }

    for (const transaction of transactions) {
      await waitForStatus(transaction, 'APPROVED');
      expect(await outboxOf(transaction)).toHaveLength(1);
    }
    expect(deadLetters.messages.length).toBe(before);
  }, 120_000);
});
