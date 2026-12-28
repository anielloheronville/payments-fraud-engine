import { randomUUID } from 'node:crypto';
import type { KafkaJS } from '@confluentinc/kafka-javascript';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { TOPICS } from '@payments/shared';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TEST_ENV } from '../../test/stack.js';
import {
  admin,
  balanceOf,
  collect,
  countOf,
  createAccount,
  insertTransaction,
  kafka,
  type TestTransaction,
  transactionEvent,
} from '../../test/support.js';
import { AppModule } from '../src/app.module.js';
import { LedgerService } from '../src/ledger.service.js';

let ledger: INestApplicationContext;
let producer: KafkaJS.Producer;
let deadLetters: Awaited<ReturnType<typeof collect>>;
let merchant: string;

beforeAll(async () => {
  ledger = await NestFactory.createApplicationContext(AppModule, { logger: false });
  producer = kafka.producer();
  await producer.connect();
  deadLetters = await collect(TOPICS.deadLetter);
  merchant = await createAccount('MERCHANT');
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await ledger?.close();
  await producer?.disconnect();
  await deadLetters?.stop();
  await admin.end();
});

const approved = async (amount = 10_000, status = 'APPROVED') =>
  insertTransaction(await createAccount('CUSTOMER'), merchant, { amount, status });
const approvedEvent = (transaction: TestTransaction) =>
  transactionEvent('TRANSACTION_APPROVED', transaction);

const publish = (key: string, ...events: object[]) =>
  producer.send({
    topic: TOPICS.approved,
    messages: events.map((event) => ({ key, value: JSON.stringify(event) })),
  });

async function entriesOf(transaction: TestTransaction): Promise<string[]> {
  const { rows } = await admin.query(
    `SELECT l.entry_type, a.account_type, l.amount_cents
       FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
      WHERE l.transaction_id = $1 ORDER BY l.entry_type DESC, l.amount_cents DESC`,
    [transaction.id],
  );
  return rows.map((row) => `${row.entry_type} ${row.account_type} ${row.amount_cents}`);
}

const statusOf = async ({ id }: TestTransaction) =>
  (await admin.query('SELECT status FROM transactions WHERE id = $1', [id])).rows[0].status;
const waitUntilSettled = (transaction: TestTransaction) =>
  vi.waitFor(async () => expect(await statusOf(transaction)).toBe('SETTLED'), 30_000);
const deadLettersOf = (key: string) => deadLetters.messages.filter((m) => m.key === key);

describe('lançamento', () => {
  it('lança o pagamento, muda a situação e registra a auditoria', async () => {
    const transaction = await approved(150_000);
    await publish(transaction.account, approvedEvent(transaction));

    await waitUntilSettled(transaction);
    expect(await entriesOf(transaction)).toEqual([
      'DEBIT CUSTOMER 150000',
      'CREDIT MERCHANT 145515',
      'CREDIT PLATFORM_FEE 4485',
    ]);
    const { rows } = await admin.query('SELECT * FROM audit_logs WHERE entity_id = $1', [
      transaction.id,
    ]);
    expect(rows).toMatchObject([
      {
        action: 'SETTLED',
        actor_id: 'ledger-service',
        old_state: { status: 'APPROVED' },
        new_state: {
          status: 'SETTLED',
          amount_cents: 150_000,
          currency: 'BRL',
          fee_cents: 4485,
          trace_id: 'trace-teste',
        },
      },
    ]);
  });

  it('usa o valor do banco, e não o do evento', async () => {
    const transaction = await approved(10);
    const event = approvedEvent(transaction);
    await publish(transaction.account, {
      ...event,
      payload: { ...event.payload, amount_cents: 999_999 },
    });
    await waitUntilSettled(transaction);
    expect(await entriesOf(transaction)).toEqual(['DEBIT CUSTOMER 10', 'CREDIT MERCHANT 10']);
  });
});

describe('saldo', () => {
  it('a compra consome a reserva do cliente e credita o líquido do lojista', async () => {
    const shop = await createAccount('MERCHANT');
    const account = await createAccount('CUSTOMER', { balance: 25_000 });
    const transaction = await insertTransaction(account, shop, { status: 'APPROVED' });
    expect(await balanceOf(account)).toBe('15000 + 10000');

    await publish(account, approvedEvent(transaction));
    await waitUntilSettled(transaction);
    expect(await balanceOf(account)).toBe('15000 + 0');
    expect(await balanceOf(shop)).toBe('9701 + 0');
  });

  it('o Pix passa o valor inteiro, sem tarifa', async () => {
    const [from, to] = [
      await createAccount('CUSTOMER', { balance: 10_000 }),
      await createAccount('CUSTOMER', { balance: 0 }),
    ];
    const pix = await insertTransaction(from, to, { type: 'PIX', status: 'APPROVED' });
    await publish(from, approvedEvent(pix));

    await waitUntilSettled(pix);
    expect(await entriesOf(pix)).toEqual(['DEBIT CUSTOMER 10000', 'CREDIT CUSTOMER 10000']);
    expect([await balanceOf(from), await balanceOf(to)]).toEqual(['0 + 0', '10000 + 0']);
  });

  it('o depósito entra pelo caixa do banco', async () => {
    const account = await createAccount('CUSTOMER', { balance: 0 });
    const deposit = await insertTransaction(account, null, { type: 'DEPOSIT', status: 'APPROVED' });
    await publish(account, approvedEvent(deposit));

    await waitUntilSettled(deposit);
    expect(await entriesOf(deposit)).toEqual(['DEBIT BANK_CASH 10000', 'CREDIT CUSTOMER 10000']);
    expect(await balanceOf(account)).toBe('10000 + 0');
  });

  it('o estorno desfaz cada linha, mesmo com uma conta de tarifas que o serviço não conhece', async () => {
    const shop = await createAccount('MERCHANT', { balance: 9_701 });
    const account = await createAccount('CUSTOMER', { balance: 0 });
    const original = await insertTransaction(account, shop, { status: 'REFUNDED' });
    const { rows } = await admin.query(
      `INSERT INTO accounts (external_ref, account_type)
       VALUES (gen_random_uuid(), 'PLATFORM_FEE') RETURNING id`,
    );
    await admin.query(
      `INSERT INTO ledger_entries (transaction_id, account_id, entry_type, amount_cents)
       VALUES ($1, $2, 'DEBIT', 10000), ($1, $3, 'CREDIT', 9701), ($1, $4, 'CREDIT', 299)`,
      [original.id, account, shop, rows[0].id],
    );
    const refund = await insertTransaction(shop, account, {
      type: 'REFUND',
      original: original.id,
      amount: 9_701, // a reserva: o que o lojista recebeu de fato
      status: 'APPROVED',
    });
    await publish(shop, approvedEvent(refund));

    await waitUntilSettled(refund);
    expect(await entriesOf(refund)).toEqual([
      'DEBIT MERCHANT 9701',
      'DEBIT PLATFORM_FEE 299',
      'CREDIT CUSTOMER 10000',
    ]);
    expect([await balanceOf(shop), await balanceOf(account)]).toEqual(['0 + 0', '10000 + 0']);
  });

  it('soma certo quando lotes simultâneos creditam o mesmo lojista', async () => {
    const shop = await createAccount('MERCHANT');
    const payer = await createAccount('CUSTOMER');
    const sales = await Promise.all(
      Array.from({ length: 300 }, () =>
        insertTransaction(payer, shop, { amount: 1_000, status: 'APPROVED' }),
      ),
    );
    // Uma chave por evento espalha as vendas por todas as partições, processadas em paralelo.
    await Promise.all(sales.map((sale) => publish(randomUUID(), approvedEvent(sale))));

    await vi.waitFor(async () => expect(await balanceOf(shop)).toBe('291000 + 0'), 30_000);
    expect(await balanceOf(payer)).toBe('99700000 + 0');
  });

  it('manda para a DLQ, sem lançar, um débito que deixaria a conta negativa', async () => {
    const transaction = await approved();
    await admin.query('UPDATE account_balances SET held_cents = 0 WHERE account_id = $1', [
      transaction.account,
    ]);
    const event = approvedEvent(transaction);
    await publish(transaction.account, event);

    await vi.waitFor(() => expect(deadLettersOf(event.event_id)).toHaveLength(1), 30_000);
    expect(await entriesOf(transaction)).toEqual([]);
    expect(await statusOf(transaction)).toBe('APPROVED');
  });
});

describe('proteção contra lançamento indevido', () => {
  it('lança uma única vez, mesmo com o evento repetido ou reemitido', async () => {
    const transaction = await approved();
    const event = approvedEvent(transaction);
    const reissued = approvedEvent(transaction); // outro event_id
    const last = await approved();
    await publish('mesma-particao', event, event, reissued);
    await publish('mesma-particao', event);
    await publish('mesma-particao', approvedEvent(last));

    await waitUntilSettled(last);
    expect(await entriesOf(transaction)).toHaveLength(3);
  });

  it.each(['PENDING', 'FLAGGED', 'REJECTED'])(
    'manda para a DLQ um evento de aprovação de transação %s',
    async (status) => {
      const transaction = await approved(10_000, status);
      const event = approvedEvent(transaction);
      await publish(transaction.account, event);

      await vi.waitFor(() => expect(deadLettersOf(event.event_id)).toHaveLength(1), 30_000);
      expect(deadLettersOf(event.event_id)[0]!.headers).toMatchObject({
        'x-consumer-group': 'ledger-service',
        'x-error-message': `Transação não está aprovada: ${status}`,
      });
      expect(await statusOf(transaction)).toBe(status);
      expect(await entriesOf(transaction)).toEqual([]);
    },
  );

  it('não deixa lançamento pela metade quando falha depois de gravar', async () => {
    const transaction = await approved();
    const service = ledger.get(LedgerService);
    const original = service.handle.bind(service);
    let failures = 0;
    vi.spyOn(service, 'handle').mockImplementation(async (client, events) => {
      const result = await original(client, events);
      const affected = events.some((event) => event.payload.transaction_id === transaction.id);
      if (affected && failures < 2) {
        failures += 1;
        throw new Error('falha simulada');
      }
      return result;
    });
    await publish(transaction.account, approvedEvent(transaction));

    await waitUntilSettled(transaction);
    expect(failures).toBe(2);
    expect(await entriesOf(transaction)).toHaveLength(3);
  });

  it('em um lote com uma transação suspeita, lança todas as outras', async () => {
    const good = await Promise.all(Array.from({ length: 150 }, () => approved()));
    const suspicious = await approved(10_000, 'FLAGGED');
    const events = good.map(approvedEvent);
    const bad = approvedEvent(suspicious);
    events.splice(75, 0, bad);
    await publish(randomUUID(), ...events);

    await waitUntilSettled(good.at(-1)!);
    await vi.waitFor(() => expect(deadLettersOf(bad.event_id)).toHaveLength(1), 30_000);
    const ids = good.map((transaction) => transaction.id);
    expect(await countOf('ledger_entries WHERE transaction_id = ANY($1)', [ids])).toBe(450);
    expect(await entriesOf(suspicious)).toEqual([]);
  });
});

describe('garantias do banco', () => {
  it('recusa um lançamento que não fecha', async () => {
    const transaction = await approved();
    const insert = admin.query(
      `INSERT INTO ledger_entries (transaction_id, account_id, entry_type, amount_cents)
       VALUES ($1, $2, 'DEBIT', 100), ($1, $3, 'CREDIT', 99)`,
      [transaction.id, transaction.account, merchant],
    );
    await expect(insert).rejects.toThrow('lançamento desequilibrado');
    expect(await entriesOf(transaction)).toEqual([]);
  });

  it('em um lote, aponta a transação errada, sem que uma compense a outra', async () => {
    const [good, over, under] = [await approved(), await approved(), await approved()];
    const post = (...lines: [TestTransaction, credit: number, currency?: string][]) =>
      admin.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, entry_type, amount_cents, currency)
         SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::bigint[], $5::text[])`,
        [
          lines.flatMap(([{ id }]) => [id, id]),
          lines.flatMap(([{ account }]) => [account, merchant]),
          lines.flatMap(() => ['DEBIT', 'CREDIT']),
          lines.flatMap(([, credit]) => [100, credit]),
          lines.flatMap(([, , currency = 'BRL']) => ['BRL', currency]),
        ],
      );

    await expect(post([good, 100], [over, 101])).rejects.toThrow(`transação ${over.id}`);
    // No total, os dois erros se anulam.
    await expect(post([over, 101], [under, 99])).rejects.toThrow('lançamento desequilibrado');
    await expect(post([good, 100, 'USD'])).rejects.toThrow('lançamento desequilibrado');
    expect(await entriesOf(good)).toEqual([]);
    await post([good, 100]);
    expect(await entriesOf(good)).toHaveLength(2);
  });

  it('a aplicação não consegue gravar direto em uma partição, fora da conferência', async () => {
    const { rows } = await admin.query<{ name: string }>(
      `SELECT inhrelid::regclass::text AS name FROM pg_inherits
        WHERE inhparent = 'ledger_entries'::regclass`,
    );
    expect(rows.length).toBeGreaterThan(0);
    const app = new pg.Client({ connectionString: TEST_ENV.DATABASE_URL });
    await app.connect();
    try {
      for (const { name } of rows) {
        await expect(app.query(`INSERT INTO ${name} DEFAULT VALUES`)).rejects.toThrow(
          'permission denied',
        );
      }
    } finally {
      await app.end();
    }
  });

  it('recusa alterar ou apagar um lançamento, até para o administrador', async () => {
    const transaction = await approved();
    await publish(transaction.account, approvedEvent(transaction));
    await waitUntilSettled(transaction);

    for (const sql of [
      'UPDATE ledger_entries SET amount_cents = 1',
      'DELETE FROM ledger_entries',
    ]) {
      const change = admin.query(`${sql} WHERE transaction_id = $1`, [transaction.id]);
      await expect(change).rejects.toThrow('somente inserção');
    }
  });
});
