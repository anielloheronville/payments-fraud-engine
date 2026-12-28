import { randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { type EventEnvelope, TOPICS } from '@payments/shared';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AppModule as FraudEngine } from '../fraud-engine/src/app.module.js';
import { AppModule as LedgerService } from '../ledger-service/src/app.module.js';
import { paymentBody, postPayment, startApi } from '../transaction-api/test/support.js';
import { admin, balanceOf, collect, countOf, createAccount } from './support.js';

vi.hoisted(() => {
  process.env.OUTBOX_RELAY_ENABLED = 'true';
});

let api: NestExpressApplication;
let consumers: INestApplicationContext[];
let decisions: Awaited<ReturnType<typeof collect>>;

beforeAll(async () => {
  api = await startApi();
  consumers = await Promise.all(
    [FraudEngine, LedgerService].map((module) =>
      NestFactory.createApplicationContext(module, { logger: false }),
    ),
  );
  decisions = await collect(TOPICS.approved, TOPICS.flagged);
});

afterAll(async () => {
  await decisions?.stop();
  await Promise.all((consumers ?? []).map((app) => app.close()));
  await api?.close();
  await admin.end();
});

it('leva o pagamento da API até o ledger, com revisão manual da transação suspeita', async () => {
  const account = await createAccount('CUSTOMER');
  const merchant = await createAccount('MERCHANT');
  const ids: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const { body } = await postPayment(api, paymentBody(account, merchant, { amountCents: 1_000 }))
      .set('X-Request-Id', `compra-${i + 1}`)
      .expect(201);
    ids.push(body.id);
  }

  const decided = () => decisions.messages.filter((message) => message.key === account);
  await vi.waitFor(() => expect(decided()).toHaveLength(6), 45_000);

  // As cinco primeiras passam; a sexta excede o limite de compras em 5 minutos.
  const byTopic = (topic: string) =>
    decided()
      .filter((message) => message.topic === topic)
      .map((message) => JSON.parse(message.value) as EventEnvelope);
  expect(byTopic(TOPICS.approved).map((event) => event.payload.transaction_id)).toEqual(
    ids.slice(0, 5),
  );
  expect(byTopic(TOPICS.flagged)).toMatchObject([
    {
      trace_id: 'compra-6',
      payload: { transaction_id: ids[5], risk_reasons: [{ rule: 'VELOCITY_COUNT' }] },
    },
  ]);

  // Só as aprovadas chegam ao ledger; a suspeita espera a revisão.
  const statuses = async () => {
    const found = await Promise.all(
      ids.map((id) => request(api.getHttpServer()).get(`/v1/transactions/${id}`).expect(200)),
    );
    return found.map(({ body }) => body.status);
  };
  await vi.waitFor(
    async () => expect(await statuses()).toEqual([...Array(5).fill('SETTLED'), 'FLAGGED']),
    30_000,
  );

  // Aprovada pelo analista, ela segue o mesmo caminho das outras.
  await request(api.getHttpServer())
    .post(`/v1/reviews/${ids[5]}/decision`)
    .set('Authorization', 'Bearer token-da-ana-para-os-testes')
    .send({ decision: 'APPROVE', reason: 'Cliente confirmou a compra' })
    .expect(200);
  await vi.waitFor(async () => expect(await statuses()).toEqual(Array(6).fill('SETTLED')), 30_000);

  const { rows } = await admin.query(
    `SELECT a.account_type, SUM(CASE l.entry_type WHEN 'CREDIT' THEN 1 ELSE -1 END * l.amount_cents)::int AS balance
       FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
      WHERE l.transaction_id = ANY($1) GROUP BY 1 ORDER BY 1`,
    [ids],
  );
  expect(rows).toEqual([
    { account_type: 'CUSTOMER', balance: -6_000 },
    { account_type: 'MERCHANT', balance: 5_820 },
    { account_type: 'PLATFORM_FEE', balance: 180 },
  ]);
});

it('movimenta uma conta: depósito, Pix, compra, estorno e Pix rejeitado pelo analista', async () => {
  const [ana, bia] = [
    await createAccount('CUSTOMER', { balance: 0 }),
    await createAccount('CUSTOMER', { balance: 0 }),
  ];
  const shop = await createAccount('MERCHANT');
  const http = request(api.getHttpServer());
  const post = async (path: string, body: object = {}) => {
    const res = await http.post(path).set('Idempotency-Key', randomUUID()).send(body).expect(201);
    return res.body.id as string;
  };
  const reaches = (id: string, status: string) =>
    vi.waitFor(
      async () => expect((await http.get(`/v1/transactions/${id}`)).body.status).toBe(status),
      30_000,
    );

  await reaches(await post('/v1/deposits', { accountId: ana, amountCents: 1_000_000 }), 'SETTLED');
  expect(await balanceOf(ana)).toBe('1000000 + 0');

  const pix = (amountCents: number) =>
    post('/v1/pix', { accountId: ana, destinationAccountId: bia, amountCents });
  await reaches(await pix(250_000), 'SETTLED');
  const purchase = await post('/v1/transactions', paymentBody(ana, shop, { amountCents: 100_000 }));
  await reaches(purchase, 'SETTLED');
  expect([await balanceOf(ana), await balanceOf(bia), await balanceOf(shop)]).toEqual([
    '650000 + 0',
    '250000 + 0',
    '97010 + 0',
  ]);

  await reaches(await post(`/v1/transactions/${purchase}/refund`), 'SETTLED');
  expect([await balanceOf(ana), await balanceOf(shop)]).toEqual(['750000 + 0', '0 + 0']);
  await reaches(purchase, 'REFUNDED');

  // Um Pix acima do limite espera o analista com o dinheiro reservado, e volta quando é rejeitado.
  const suspicious = await pix(600_000);
  await reaches(suspicious, 'FLAGGED');
  expect(await balanceOf(ana)).toBe('150000 + 600000');
  await http
    .post(`/v1/reviews/${suspicious}/decision`)
    .set('Authorization', 'Bearer token-da-ana-para-os-testes')
    .send({ decision: 'REJECT', reason: 'Cliente não reconhece o Pix' })
    .expect(200);
  expect(await balanceOf(ana)).toBe('750000 + 0');

  const { body: statement } = await http.get(`/v1/accounts/${ana}/statement`).expect(200);
  expect(
    statement.entries.map((entry: Record<string, unknown>) =>
      [entry.type, entry.direction, entry.amountCents, entry.balanceAfterCents].join(' '),
    ),
  ).toEqual([
    'REFUND CREDIT 100000 750000',
    'PURCHASE DEBIT 100000 650000',
    'PIX DEBIT 250000 750000',
    'DEPOSIT CREDIT 1000000 1000000',
  ]);
});

it('com Pix cruzados e estornos simultâneos, não cria nem perde um centavo', async () => {
  const deadlocks = async () =>
    (
      await admin.query('SELECT deadlocks::int FROM pg_stat_database WHERE datname = $1', [
        'payments_db',
      ])
    ).rows[0].deadlocks as number;
  const deadlocksBefore = await deadlocks();
  const OPENING = 10_000;
  const accounts = await Promise.all(
    Array.from({ length: 60 }, () => createAccount('CUSTOMER', { balance: OPENING })),
  );
  const http = request(api.getHttpServer());

  // Cada conta envia 5 Pix, o máximo sem ir para revisão, para destinos que também estão enviando.
  // São 60 pedidos por vez: o Windows recusa conexões quando centenas chegam no mesmo instante.
  const ids: string[] = [];
  for (const distance of [1, 7, 13, 29, 41]) {
    const sent = await Promise.all(
      accounts.map((accountId, i) =>
        http
          .post('/v1/pix')
          .set('Idempotency-Key', randomUUID())
          .send({
            accountId,
            destinationAccountId: accounts[(i + distance) % accounts.length],
            amountCents: 10 * distance + i,
          })
          .expect(201),
      ),
    );
    ids.push(...sent.map(({ body }) => body.id as string));
  }
  const settled = (count: number) =>
    vi.waitFor(
      async () =>
        expect(
          await countOf(
            `transactions WHERE status = 'SETTLED' AND (id = ANY($1) OR original_transaction_id = ANY($1))`,
            [ids],
          ),
        ).toBe(count),
      30_000,
    );
  await settled(300);

  // Metade é estornada: a original sai de SETTLED e entra o estorno, também liquidado.
  const half = ids.filter((_, n) => n % 2 === 0);
  for (let from = 0; from < half.length; from += 50) {
    const wave = half.slice(from, from + 50);
    await Promise.all(wave.map((id) => http.post(`/v1/transactions/${id}/refund`).expect(201)));
  }
  await settled(300);

  const { rows } = await admin.query(
    `SELECT COUNT(*)::int AS accounts, SUM(b.available_cents)::int AS total, SUM(b.held_cents)::int AS held,
            COUNT(*) FILTER (WHERE b.available_cents = $2 + l.balance)::int AS matching
       FROM account_balances b
       JOIN (SELECT account_id, SUM(CASE entry_type WHEN 'CREDIT' THEN amount_cents ELSE -amount_cents END) AS balance
               FROM ledger_entries GROUP BY 1) l USING (account_id)
      WHERE account_id = ANY($1)`,
    [accounts, OPENING],
  );
  expect(rows[0]).toEqual({ accounts: 60, total: 60 * OPENING, held: 0, matching: 60 });
  expect((await deadlocks()) - deadlocksBefore).toBe(0);
});
