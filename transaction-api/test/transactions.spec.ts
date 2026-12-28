import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Outbox } from '@payments/shared';
import { TEST_ENV } from '../../test/stack.js';
import { admin, countOf, createAccount } from '../../test/support.js';
import { validateEnv } from '../src/config.js';
import { paymentBody, postPayment, startApi } from './support.js';

let app: NestExpressApplication;
let customer: string;
let merchant: string;
const logs: string[] = [];

beforeAll(async () => {
  const capture = (...args: unknown[]) => void logs.push(JSON.stringify(args));
  app = await startApi({ log: capture, error: capture, warn: capture });
  customer = await createAccount('CUSTOMER');
  merchant = await createAccount('MERCHANT');
});

afterAll(async () => {
  await app?.close();
  await admin.end();
});

const keysUsed = (key: string) => countOf('idempotency_keys WHERE idempotency_key = $1', [key]);
const eventsFor = (transactionId: string) =>
  countOf(`outbox_events WHERE payload->>'transaction_id' = $1`, [transactionId]);

describe('criação', () => {
  it('grava transação, auditoria e evento', async () => {
    const res = await postPayment(app, paymentBody(customer, merchant), 'pedido-1')
      .set('X-Request-Id', 'trace-1')
      .expect(201);

    expect(res.headers['x-request-id']).toBe('trace-1');
    expect(res.body).toEqual({
      id: expect.any(String),
      type: 'PURCHASE',
      status: 'PENDING',
      accountId: customer,
      counterpartyId: merchant,
      originalTransactionId: null,
      amountCents: 150_000,
      currency: 'BRL',
      cardBrand: 'visa',
      cardLast4: '4242',
      createdAt: expect.any(String),
    });

    const { rows } = await admin.query(
      `SELECT * FROM outbox_events WHERE payload->>'transaction_id' = $1`,
      [res.body.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      topic: 'payments.transactions.created.v1',
      message_key: customer,
      event_type: 'TRANSACTION_CREATED',
      event_version: '1.1',
      trace_id: 'trace-1',
      published_at: null,
      payload: {
        transaction_id: res.body.id,
        idempotency_key: 'pedido-1',
        type: 'PURCHASE',
        account_id: customer,
        counterparty_id: merchant,
        merchant_id: merchant,
        amount_cents: 150_000,
        payment_token: 'tok_visa_9f8e7d6c5b4a',
      },
    });
    expect(await countOf('audit_logs WHERE entity_id = $1', [res.body.id])).toBe(1);
  });

  it('permite ao consumer achar a transação pelo created_at do evento', async () => {
    const { body } = await postPayment(app, paymentBody(customer, merchant)).expect(201);
    const { rows } = await admin.query(
      `SELECT payload->>'created_at' AS created_at FROM outbox_events
        WHERE payload->>'transaction_id' = $1`,
      [body.id],
    );
    const found = await countOf('transactions WHERE id = $1 AND created_at = $2', [
      body.id,
      rows[0].created_at,
    ]);
    expect(found).toBe(1);
  });

  it('usa a mesma chave de mensagem quando o accountId vem em maiúsculas', async () => {
    const { body } = await postPayment(app, paymentBody(customer.toUpperCase(), merchant)).expect(
      201,
    );
    const total = await countOf(
      `outbox_events WHERE payload->>'transaction_id' = $1 AND message_key = $2`,
      [body.id, customer],
    );
    expect(total).toBe(1);
  });

  it('não grava nada se o evento falhar, e aceita nova tentativa com a mesma chave', async () => {
    const key = randomUUID();
    const enqueue = vi.spyOn(app.get(Outbox), 'enqueue').mockRejectedValueOnce(new Error('falha'));

    await postPayment(app, paymentBody(customer, merchant), key).expect(500);
    enqueue.mockRestore();
    expect(await keysUsed(key)).toBe(0);

    await postPayment(app, paymentBody(customer, merchant), key).expect(201);
  });
});

describe('idempotência', () => {
  it('devolve a transação original quando a chave se repete', async () => {
    const key = randomUUID();
    const first = await postPayment(app, paymentBody(customer, merchant), key).expect(201);
    const second = await postPayment(app, paymentBody(customer, merchant), key).expect(200);

    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotency-replayed']).toBe('true');
    expect(await eventsFor(first.body.id)).toBe(1);
  });

  it('cria uma única transação com 30 requisições simultâneas', async () => {
    const account = await createAccount('CUSTOMER');
    const key = randomUUID();
    const responses = await Promise.all(
      Array.from({ length: 30 }, () => postPayment(app, paymentBody(account, merchant), key)),
    );

    expect(responses.filter((res) => res.status === 201)).toHaveLength(1);
    expect(responses.filter((res) => res.status === 200)).toHaveLength(29);
    expect(new Set(responses.map((res) => res.body.id)).size).toBe(1);
    expect(await countOf('transactions WHERE account_id = $1', [account])).toBe(1);
    expect(await countOf('outbox_events WHERE message_key = $1', [account])).toBe(1);
  });

  it('recusa a mesma chave com outros dados', async () => {
    const key = randomUUID();
    await postPayment(app, paymentBody(customer, merchant), key).expect(201);
    const res = await postPayment(app, paymentBody(customer, merchant, { amountCents: 1 }), key);

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('separa as chaves de lojistas diferentes', async () => {
    const key = randomUUID();
    const other = await createAccount('MERCHANT');
    await postPayment(app, paymentBody(customer, merchant), key).expect(201);
    await postPayment(app, paymentBody(customer, other), key).expect(201);
  });
});

describe('recusas', () => {
  it.each([
    ['número do cartão', { cardNumber: '4111111111111111' }],
    ['CVV', { cvv: '123' }],
    ['cartão no lugar do token', { paymentToken: '4111111111111111' }],
    ['cartão disfarçado de token', { paymentToken: 'tok_4111111111111111' }],
    ['cartão no campo da bandeira', { cardBrand: '4111111111111111' }],
    ['valor zero', { amountCents: 0 }],
    ['valor fracionado', { amountCents: 10.5 }],
    ['valor em texto', { amountCents: '100' }],
    ['conta malformada', { accountId: 'abc' }],
    ['moeda nula', { currency: null }],
  ])('400: %s', async (_, overrides) => {
    const res = await postPayment(app, paymentBody(customer, merchant, overrides));
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain('4111111111111111');
  });

  it('400: sem Idempotency-Key', () =>
    request(app.getHttpServer())
      .post('/v1/transactions')
      .send(paymentBody(customer, merchant))
      .expect(400));

  it('422: contas inexistentes, inativas ou em outra moeda, sem gastar a chave', async () => {
    const frozen = await createAccount('CUSTOMER', { status: 'FROZEN' });
    const dollar = await createAccount('MERCHANT', { currency: 'USD' });
    const cases: [string, object][] = [
      ['ACCOUNT_NOT_FOUND', paymentBody(randomUUID(), merchant)],
      ['ACCOUNT_NOT_FOUND', paymentBody(customer, randomUUID())],
      ['ACCOUNT_NOT_FOUND', paymentBody(merchant, customer)],
      ['ACCOUNT_NOT_ACTIVE', paymentBody(frozen, merchant)],
      ['CURRENCY_MISMATCH', paymentBody(customer, dollar)],
    ];
    for (const [code, body] of cases) {
      const key = randomUUID();
      const res = await postPayment(app, body, key);
      expect([res.status, res.body.code]).toEqual([422, code]);
      expect(await keysUsed(key)).toBe(0);
    }
  });
});

describe('dados sensíveis', () => {
  it('nunca grava o IP do comprador, só o HMAC', async () => {
    const clientIp = '203.0.113.77';
    const { body } = await postPayment(app, paymentBody(customer, merchant, { clientIp })).expect(
      201,
    );
    const { rows } = await admin.query(
      `SELECT t.client_ip_hash, row_to_json(t)::text || o.payload::text AS saved
         FROM transactions t JOIN outbox_events o ON o.payload->>'transaction_id' = t.id::text
        WHERE t.id = $1`,
      [body.id],
    );
    expect(rows[0].client_ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].saved).not.toContain(clientIp);
  });

  it('não deixa cartão, token nem IP nos logs', () => {
    const all = logs.join('\n');
    expect(all).toContain('/v1/transactions'); // confirma que os logs foram capturados
    for (const secret of ['4111111111111111', 'tok_visa_9f8e7d6c5b4a', '203.0.113.77']) {
      expect(all).not.toContain(secret);
    }
  });
});

describe('consulta e saúde', () => {
  it('busca por id', async () => {
    const { body } = await postPayment(app, paymentBody(customer, merchant)).expect(201);
    const http = request(app.getHttpServer());
    await http.get(`/v1/transactions/${body.id}`).expect(200, body);
    await http.get(`/v1/transactions/${randomUUID()}`).expect(404);
    await http.get('/v1/transactions/abc').expect(400);
  });

  it('informa o atraso do outbox e o dinheiro em trânsito', async () => {
    const { body } = await request(app.getHttpServer()).get('/health').expect(200);
    expect(body).toEqual({
      status: 'ok',
      outbox: { pending: expect.any(Number), oldestPendingSeconds: expect.any(Number) },
      inTransit: { count: 0, oldestSeconds: 0 },
    });
  });

  it('impede a subida com configuração inválida', () => {
    expect(() => validateEnv({ ...TEST_ENV, IP_HASH_SECRET: 'curta' })).toThrow('IP_HASH_SECRET');
    expect(() => validateEnv({ ...TEST_ENV, DATABASE_URL: undefined })).toThrow('DATABASE_URL');
    expect(() => validateEnv({ ...TEST_ENV, PORT: 'abc' })).toThrow('PORT');
  });
});
