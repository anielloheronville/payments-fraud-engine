import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { TOPICS, type TransactionType } from '@payments/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { admin, balanceOf, countOf, createAccount, insertTransaction } from '../../test/support.js';
import { paymentBody, postPayment, startApi } from './support.js';

let app: NestExpressApplication;
let merchant: string;

beforeAll(async () => {
  app = await startApi();
  merchant = await createAccount('MERCHANT');
});

afterAll(async () => {
  await app?.close();
  await admin.end();
});

const customer = (balance: number) => createAccount('CUSTOMER', { balance });
const get = (path: string) => request(app.getHttpServer()).get(path);
const post = (path: string, body: object = {}, key: string = randomUUID()) =>
  request(app.getHttpServer()).post(path).set('Idempotency-Key', key).send(body);
const pix = (from: string, to: string, amountCents: number, key?: string) =>
  post('/v1/pix', { accountId: from, destinationAccountId: to, amountCents }, key);
const eventsFor = async (transactionId: string) => {
  const { rows } = await admin.query(
    `SELECT * FROM outbox_events WHERE payload ->> 'transaction_id' = $1`,
    [transactionId],
  );
  return rows;
};

/** Transação já liquidada: lançamentos no ledger e crédito no saldo de quem recebeu. */
async function settled(
  type: TransactionType,
  account: string,
  counterparty: string | null,
  options: { amount: number; fee?: number; createdAt?: Date },
) {
  const { amount, fee = 0, createdAt = new Date() } = options;
  const transaction = await insertTransaction(account, counterparty, {
    type,
    amount,
    createdAt,
    status: 'SETTLED',
  });
  const { rows } = await admin.query(
    `INSERT INTO accounts (external_ref, account_type)
     VALUES (gen_random_uuid(), 'BANK_CASH') RETURNING id`,
  );
  const [from, to] = type === 'DEPOSIT' ? [rows[0].id, account] : [account, counterparty];
  await admin.query(
    `INSERT INTO ledger_entries (transaction_id, account_id, entry_type, amount_cents, created_at)
     SELECT $1, account_id, type, cents, $2
       FROM unnest($3::uuid[], $4::text[], $5::bigint[]) AS e (account_id, type, cents)
      WHERE cents > 0`,
    [
      transaction.id,
      createdAt,
      [from, to, rows[0].id],
      ['DEBIT', 'CREDIT', 'CREDIT'],
      [amount, amount - fee, fee],
    ],
  );
  await admin.query(
    `UPDATE account_balances SET available_cents = available_cents
            + CASE account_id WHEN $1 THEN $2::bigint ELSE -$3::bigint END
      WHERE account_id IN ($1, $4)`,
    [to, amount - fee, amount, from],
  );
  return transaction;
}

describe('saldo', () => {
  it('reserva o valor da compra até ela ser liquidada', async () => {
    const account = await customer(200_000);
    await postPayment(app, paymentBody(account, merchant)).expect(201);

    await get(`/v1/accounts/${account}/balance`).expect(200, {
      accountId: account,
      currency: 'BRL',
      availableCents: 50_000,
      heldCents: 150_000,
      totalCents: 200_000,
    });
  });

  it('recusa sem saldo, não grava nada e aceita a mesma chave depois', async () => {
    const account = await customer(149_999);
    const key = randomUUID();
    const res = await postPayment(app, paymentBody(account, merchant), key).expect(422);
    expect(res.body.code).toBe('INSUFFICIENT_FUNDS');
    expect(await balanceOf(account)).toBe('149999 + 0');
    expect(await countOf('transactions WHERE account_id = $1', [account])).toBe(0);
    expect(await countOf('outbox_events WHERE message_key = $1', [account])).toBe(0);

    await admin.query(
      'UPDATE account_balances SET available_cents = available_cents + 1 WHERE account_id = $1',
      [account],
    );
    await postPayment(app, paymentBody(account, merchant), key).expect(201);
    expect(await balanceOf(account)).toBe('0 + 150000');
  });

  it('com 40 Pix simultâneos e saldo para 7, aprova exatamente 7', async () => {
    const [account, other] = [await customer(7_500), await customer(0)];
    const responses = await Promise.all(
      Array.from({ length: 40 }, () => pix(account, other, 1_000)),
    );

    const statuses = responses.map((res) => res.status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(7);
    expect(statuses.filter((status) => status === 422)).toHaveLength(33);
    expect(await balanceOf(account)).toBe('500 + 7000');
    expect(await countOf('transactions WHERE account_id = $1', [account])).toBe(7);
  });

  it('reserva uma única vez quando o mesmo pedido chega repetido', async () => {
    const [account, other] = [await customer(10_000), await customer(0)];
    const key = randomUUID();
    const responses = await Promise.all(
      Array.from({ length: 15 }, () => pix(account, other, 1_000, key)),
    );
    expect(new Set(responses.map((res) => res.body.id)).size).toBe(1);
    expect(await balanceOf(account)).toBe('9000 + 1000');
  });

  it('responde 404 para conta inexistente e para conta interna do banco', async () => {
    const { rows } = await admin.query(
      `INSERT INTO accounts (external_ref, account_type)
       VALUES (gen_random_uuid(), 'PLATFORM_FEE') RETURNING id`,
    );
    for (const id of [randomUUID(), rows[0].id]) {
      await get(`/v1/accounts/${id}/balance`).expect(404);
      await get(`/v1/accounts/${id}/statement`).expect(404);
    }
  });
});

describe('Pix', () => {
  it('cria a transação e a envia para a avaliação de risco', async () => {
    const [account, other] = [await customer(10_000), await customer(0)];
    const { body } = await pix(account, other, 4_000).expect(201);
    expect(body).toMatchObject({
      type: 'PIX',
      status: 'PENDING',
      accountId: account,
      counterpartyId: other,
      amountCents: 4_000,
      currency: 'BRL',
      cardBrand: null,
    });

    const events = await eventsFor(body.id);
    expect(events).toMatchObject([
      {
        topic: TOPICS.created,
        event_type: 'TRANSACTION_CREATED',
        message_key: account,
        payload: { type: 'PIX', counterparty_id: other, amount_cents: 4_000, payment_token: null },
      },
    ]);
    expect(events[0].payload).not.toHaveProperty('merchant_id');
  });

  it('permite que um lojista envie o que recebeu', async () => {
    const shop = await createAccount('MERCHANT', { balance: 5_000 });
    await pix(shop, await customer(0), 5_000).expect(201);
    expect(await balanceOf(shop)).toBe('0 + 5000');
  });

  it('422: mesma conta, destino inexistente, inativo ou em outra moeda', async () => {
    const account = await customer(10_000);
    const frozen = await createAccount('CUSTOMER', { status: 'FROZEN' });
    const dollar = await createAccount('CUSTOMER', { currency: 'USD' });
    for (const [code, from, to] of [
      ['SAME_ACCOUNT', account, account.toUpperCase()],
      ['ACCOUNT_NOT_FOUND', account, randomUUID()],
      ['ACCOUNT_NOT_ACTIVE', account, frozen],
      ['ACCOUNT_NOT_ACTIVE', frozen, account],
      ['CURRENCY_MISMATCH', account, dollar],
    ] as const) {
      const res = await pix(from, to, 100);
      expect([res.status, res.body.code]).toEqual([422, code]);
    }
    expect(await balanceOf(account)).toBe('10000 + 0');
  });

  it('recusa a mesma chave para outro destino, outro valor ou outra operação', async () => {
    const [account, other] = [await customer(10_000), await customer(0)];
    const key = randomUUID();
    await pix(account, other, 100, key).expect(201);
    await pix(account, other, 100, key).expect(200);
    for (const attempt of [
      pix(account, other, 101, key),
      pix(account, merchant, 100, key),
      post('/v1/deposits', { accountId: account, amountCents: 100 }, key),
    ]) {
      expect((await attempt.expect(422)).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    }
  });
});

describe('depósito', () => {
  it('vai direto para o ledger e só vira saldo depois de lançado', async () => {
    const account = await customer(0);
    const { body } = await post('/v1/deposits', { accountId: account, amountCents: 5_000 }).expect(
      201,
    );
    expect(body).toMatchObject({ type: 'DEPOSIT', status: 'APPROVED', counterpartyId: null });
    expect(await eventsFor(body.id)).toMatchObject([
      {
        topic: TOPICS.approved,
        event_type: 'TRANSACTION_APPROVED',
        payload: { type: 'DEPOSIT', risk_score: null, decided_by: 'transaction-api' },
      },
    ]);
    expect(await balanceOf(account)).toBe('0 + 0');
  });

  it('400: valor zero, fracionado ou campo desconhecido', async () => {
    const accountId = await customer(0);
    for (const body of [
      { accountId, amountCents: 0 },
      { accountId, amountCents: 1.5 },
      { accountId, amountCents: 100, origem: 'boleto' },
    ]) {
      await post('/v1/deposits', body).expect(400);
    }
  });
});

describe('estorno', () => {
  const refund = (id: string) => post(`/v1/transactions/${id}/refund`);

  it('reserva do lojista só o que ele recebeu e marca a compra como estornada', async () => {
    const shop = await createAccount('MERCHANT');
    const account = await customer(10_000);
    const purchase = await settled('PURCHASE', account, shop, { amount: 10_000, fee: 299 });

    const { body } = await refund(purchase.id).expect(201);
    expect(body).toMatchObject({
      type: 'REFUND',
      status: 'APPROVED',
      accountId: shop,
      counterpartyId: account,
      originalTransactionId: purchase.id,
      amountCents: 10_000,
    });
    expect(await balanceOf(shop)).toBe('0 + 9701');
    expect((await get(`/v1/transactions/${purchase.id}`)).body.status).toBe('REFUNDED');
    expect(await eventsFor(body.id)).toMatchObject([{ topic: TOPICS.approved, message_key: shop }]);
    expect(
      await countOf(`audit_logs WHERE entity_id = $1 AND action = 'REFUNDED'`, [purchase.id]),
    ).toBe(1);
  });

  it('cria um único estorno com 20 pedidos simultâneos', async () => {
    const [from, to] = [await customer(1_000), await customer(5_000)];
    const { id } = await settled('PIX', from, to, { amount: 1_000 });
    const responses = await Promise.all(Array.from({ length: 20 }, () => refund(id)));

    expect(responses.filter((res) => res.status === 201)).toHaveLength(1);
    expect(responses.filter((res) => res.status === 200)).toHaveLength(19);
    expect(new Set(responses.map((res) => res.body.id)).size).toBe(1);
    expect(await balanceOf(to)).toBe('5000 + 1000');
  });

  it('recusa quando quem recebeu já gastou o dinheiro', async () => {
    const [from, to] = [await customer(1_000), await customer(0)];
    const { id } = await settled('PIX', from, to, { amount: 1_000 });
    await pix(to, merchant, 1).expect(201);

    expect((await refund(id).expect(422)).body.code).toBe('INSUFFICIENT_FUNDS');
    expect((await get(`/v1/transactions/${id}`)).body.status).toBe('SETTLED');
  });

  it('recusa o que não foi liquidado, depósito, estorno e transação inexistente', async () => {
    const account = await customer(100_000);
    for (const status of ['PENDING', 'FLAGGED', 'APPROVED', 'REJECTED']) {
      const { id } = await insertTransaction(account, merchant, { status });
      expect((await refund(id).expect(409)).body.code).toBe('NOT_SETTLED');
    }
    const deposit = await settled('DEPOSIT', account, null, { amount: 100 });
    const other = await insertTransaction(account, merchant, {
      type: 'REFUND',
      original: randomUUID(),
      status: 'SETTLED',
    });
    for (const { id } of [deposit, other]) {
      expect((await refund(id).expect(422)).body.code).toBe('NOT_REFUNDABLE');
    }
    await refund(randomUUID()).expect(404);
  });
});

describe('extrato', () => {
  it('mostra o saldo após cada lançamento, igual em qualquer tamanho de página', async () => {
    const [account, other] = [await customer(0), await customer(0)];
    const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 12, 0, second));
    await settled('DEPOSIT', account, null, { amount: 10_000, createdAt: at(0) });
    await settled('PIX', account, other, { amount: 1_000, createdAt: at(1) });
    // Dois lançamentos no mesmo instante, como em um lote do ledger.
    await settled('PURCHASE', account, merchant, { amount: 500, fee: 15, createdAt: at(2) });
    await settled('PIX', other, account, { amount: 300, createdAt: at(2) });
    await settled('PIX', account, other, { amount: 2_000, createdAt: at(3) });
    await pix(account, other, 700).expect(201); // só reservado: ainda não é um lançamento

    const pageOf = async (limit: number, cursor?: string) =>
      (await get(`/v1/accounts/${account}/statement`).query({ limit, cursor }).expect(200)).body;
    const whole = await pageOf(100);
    expect(whole.nextCursor).toBeNull();
    expect(whole.entries).toHaveLength(5);
    expect(whole.entries[0]).toMatchObject({
      type: 'PIX',
      direction: 'DEBIT',
      amountCents: 2_000,
      balanceAfterCents: 6_800,
      counterparty: other,
      createdAt: at(3).toISOString(),
    });
    expect(whole.entries[4]).toMatchObject({
      type: 'DEPOSIT',
      direction: 'CREDIT',
      balanceAfterCents: 10_000,
      counterparty: null,
    });

    for (const limit of [1, 2, 3]) {
      const entries: unknown[] = [];
      let cursor: string | undefined;
      do {
        const page = await pageOf(limit, cursor);
        entries.push(...page.entries);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(entries).toEqual(whole.entries);
    }
  });

  it('400: limite ou cursor inválido', async () => {
    const account = await customer(0);
    const bad = Buffer.from(`1'; DROP TABLE x|${randomUUID()}`).toString('base64url');
    for (const query of [{ limit: 0 }, { limit: 101 }, { cursor: 'abc' }, { cursor: bad }]) {
      await get(`/v1/accounts/${account}/statement`).query(query).expect(400);
    }
  });
});
