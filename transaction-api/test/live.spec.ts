import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { LiveSnapshot } from '@payments/shared';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { ADMIN_DATABASE_URL, TEMPLATE_DATABASE, TEST_ENV } from '../../test/stack.js';
import { admin, createAccount } from '../../test/support.js';

const ANA = 'token-da-ana-para-os-testes';
const WATCHER = 'token-do-vigia-para-os-testes';
const DATABASE = 'live_spec';
const inDatabase = (url: string) => url.replace(/\/[^/]+$/, `/${DATABASE}`);
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/** Um banco só deste arquivo: a tela soma tudo o que aconteceu nos últimos minutos. */
let db: pg.Pool;
let app: NestExpressApplication;
let customer: string;
let merchant: string;
const apps: NestExpressApplication[] = [];

/** A configuração é lida quando os módulos são importados: cada API importa a sua cópia. */
async function startApiWith(env: Record<string, string>): Promise<NestExpressApplication> {
  Object.assign(process.env, { ...TEST_ENV, DATABASE_URL: inDatabase(TEST_ENV.DATABASE_URL) }, env);
  vi.resetModules();
  const { startApi } = await import('./support.js');
  const started = await startApi();
  apps.push(started);
  return started;
}

beforeAll(async () => {
  await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DATABASE} TEMPLATE ${TEMPLATE_DATABASE}`);
  db = new pg.Pool({ connectionString: inDatabase(ADMIN_DATABASE_URL), max: 3 });
  customer = await createAccount('CUSTOMER', { db });
  merchant = await createAccount('MERCHANT', { db });
  app = await startApiWith({});
});

afterAll(async () => {
  await Promise.all(apps.map((started) => started.close()));
  await db?.end();
  await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await admin.end();
});

const get = (from = app) =>
  request(from.getHttpServer()).get('/v1/live').set('Authorization', `Bearer ${ANA}`);

/** A leitura vale por um segundo para todos que pedem: espera a que vem depois de `previous`. */
async function live(previous?: LiveSnapshot): Promise<LiveSnapshot> {
  for (;;) {
    const { body } = await get().expect(200);
    if (body.at !== previous?.at) return body as LiveSnapshot;
    await sleep(200);
  }
}

const post = (path: string, body: object) =>
  request(app.getHttpServer())
    .post(path)
    .set('Idempotency-Key', randomUUID())
    .send(body)
    .expect(201);
const deposit = () => post('/v1/deposits', { accountId: customer, amountCents: 500_000 });
const purchase = () =>
  post('/v1/transactions', {
    accountId: customer,
    merchantId: merchant,
    amountCents: 150_000,
    currency: 'BRL',
    paymentToken: 'tok_visa_9f8e7d6c5b4a',
    cardBrand: 'visa',
    cardLast4: '4242',
    cardBin: '411111',
  });

/** Grava na auditoria o que o Fraud Engine e o ledger gravariam, `secondsAgo` segundos atrás. */
async function audit(id: string, action: string, state: object, secondsAgo = 0): Promise<void> {
  await db.query(
    `INSERT INTO audit_logs (entity_type, entity_id, action, actor_id, new_state, created_at)
     VALUES ('TRANSACTION', $1, $2, 'teste', $3, NOW() - make_interval(secs => $4))`,
    [id, action, state, secondsAgo],
  );
}
const settled = (amount: number, currency = 'BRL') => ({
  status: 'SETTLED',
  amount_cents: amount,
  currency,
});

it('exige um token de analista ou de quem monitora o banco', async () => {
  await request(app.getHttpServer()).get('/v1/live').expect(401);
  await request(app.getHttpServer())
    .get('/v1/live')
    .set('Authorization', 'Bearer token-que-ninguem-cadastrou')
    .expect(401);
});

it('mostra o que foi recebido, liquidado no prazo, enviado à revisão e recusado', async () => {
  // Pela API: um depósito, que fica sem liquidar, e duas compras.
  await deposit();
  const onTime = (await purchase()).body.id as string;
  const waiting = (await purchase()).body.id as string;
  await audit(onTime, 'RISK_ASSESSED', { status: 'APPROVED' });
  await audit(onTime, 'SETTLED', settled(150_000));
  await audit(waiting, 'RISK_ASSESSED', { status: 'FLAGGED' });
  await db.query(`UPDATE transactions SET status = 'FLAGGED', updated_at = NOW() WHERE id = $1`, [
    waiting,
  ]);

  // Liquidada 10 s depois de criada: fora do prazo de 3 s.
  const late = randomUUID();
  await audit(late, 'CREATED', { status: 'APPROVED' }, 10);
  await audit(late, 'SETTLED', settled(30_000));

  // Passaram pela revisão manual: o tempo delas depende de uma pessoa e não entra na medida.
  const [approved, rejected] = [randomUUID(), randomUUID()];
  for (const id of [approved, rejected]) {
    await audit(id, 'CREATED', { status: 'PENDING' }, 20);
    await audit(id, 'RISK_ASSESSED', { status: 'FLAGGED' }, 19);
  }
  await audit(approved, 'MANUALLY_REVIEWED', { status: 'APPROVED' });
  await audit(approved, 'SETTLED', settled(70_000));
  await audit(rejected, 'MANUALLY_REVIEWED', { status: 'REJECTED' });

  const dollars = randomUUID();
  await audit(dollars, 'CREATED', { status: 'APPROVED' });
  await audit(dollars, 'SETTLED', settled(999, 'USD'));
  // Cópia de um Pix vindo de outra divisão: quem conta a liquidação é a divisão de origem.
  await audit(randomUUID(), 'SETTLED', { status: 'SETTLED', from_shard: 2 });

  const snapshot = await live();
  expect(snapshot).toMatchObject({ windowSeconds: 600, bucketSeconds: 5, targetMs: 3_000 });
  expect(snapshot.totals).toEqual({
    received: 7,
    settled: 4,
    flagged: 3,
    rejected: 1,
    settledAmounts: expect.arrayContaining([
      { currency: 'BRL', amountCents: 250_000 },
      { currency: 'USD', amountCents: 999 },
    ]),
  });

  const { series, settleTimes } = snapshot;
  expect(series.received).toHaveLength(120);
  expect(Date.parse(snapshot.at) - Date.parse(series.from)).toBeLessThanOrEqual(600_000);
  expect(Date.parse(snapshot.at) - Date.parse(series.from)).toBeGreaterThan(595_000);
  expect([sum(series.received), sum(series.settled)]).toEqual([7, 4]);
  expect([sum(series.measured), sum(series.onTime)]).toEqual([3, 2]);

  expect(settleTimes.recent).toEqual(settleTimes.window);
  expect(settleTimes.window).toMatchObject({ measured: 3, onTime: 2 });
  expect(settleTimes.boundsMs).toHaveLength(settleTimes.window.histogram.length - 1);
  expect(sum(settleTimes.window.histogram)).toBe(3);
  // 10 s caem na faixa de 10 a 15 s.
  expect(settleTimes.window.histogram[settleTimes.boundsMs.indexOf(15_000)]).toBe(1);

  expect(snapshot.reviewing).toMatchObject({
    count: 1,
    amounts: [{ currency: 'BRL', amountCents: 150_000 }],
  });
  expect(snapshot.reviewing.oldestSeconds).toBeLessThan(30);
  // Nos testes o relay fica desligado: os três eventos da API esperam no outbox.
  expect(snapshot.queues.outbox.count).toBe(3);
  expect(snapshot.queues.inTransit).toEqual({ count: 0, oldestSeconds: 0 });
  expect(snapshot.unavailableShards).toBeUndefined();

  // Em um Kafka recém-criado, as filas levam alguns segundos para poderem ser medidas. Até lá a
  // tela mostra o resto.
  const kafka = await vi.waitFor(
    async () => {
      const { queues } = await live();
      expect(queues.kafka).not.toBeNull();
      return queues.kafka;
    },
    { timeout: 30_000, interval: 1_000 },
  );
  expect(kafka).toEqual({
    fraud: expect.any(Number),
    ledger: expect.any(Number),
    transfers: 0,
    deadLetters: expect.any(Number),
  });
});

it('acompanha o que acontece depois, sem perder o que já contou', async () => {
  const before = await live();
  const { id } = (await deposit()).body as { id: string };
  await audit(id, 'SETTLED', settled(500_000));
  const after = await live(before);
  expect(after.totals).toMatchObject({
    received: before.totals.received + 1,
    settled: before.totals.settled + 1,
  });
  expect(after.settleTimes.window.onTime).toBe(before.settleTimes.window.onTime + 1);

  // Depois que os intervalos de antes se encerram, só os novos são lidos de novo.
  await sleep(7_000);
  await live(after);
  await deposit();
  const later = await live(await live());
  expect(later.totals).toMatchObject({
    received: before.totals.received + 2,
    settled: before.totals.settled + 1,
    flagged: before.totals.flagged,
  });
  expect(later.totals.settledAmounts).toContainEqual({ currency: 'BRL', amountCents: 750_000 });
  expect(later.series.from > before.series.from).toBe(true);
  expect(sum(later.series.received)).toBe(later.totals.received);
});

it('sem o Kafka, mostra o resto e avisa que não mediu as filas dele', async () => {
  const withoutKafka = await startApiWith({ KAFKA_BROKERS: '127.0.0.1:1' });
  const startedAt = performance.now();
  const { body } = await get(withoutKafka).expect(200);
  expect(performance.now() - startedAt).toBeLessThan(5_000);
  expect(body.queues.kafka).toBeNull();
  expect(body.queues.outbox.count).toBeGreaterThan(0);
  expect(body.totals.received).toBeGreaterThan(0);
});

it('sem o banco de dados, responde 503', async () => {
  const withoutDatabase = await startApiWith({
    DATABASE_URL: 'postgresql://payments_app:payments_app@127.0.0.1:1/payments_db',
  });
  const { body } = await get(withoutDatabase).expect(503);
  expect(body.message).toBe('Banco de dados indisponível');
});

it('o token de quem monitora lê a tela, mas não entra na revisão', async () => {
  const as = (path: string) =>
    request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${WATCHER}`);
  await as('/v1/live').expect(200);
  await as('/v1/me').expect(401);
  await as('/v1/reviews').expect(401);
});
