import { randomUUID } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import type { INestApplicationContext, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { type EventEnvelope, groupOf, shardOf, TOPICS } from '@payments/shared';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { paymentBody } from '../transaction-api/test/support.js';
import { ADMIN_DATABASE_URL, TEMPLATE_DATABASE, TEST_ENV } from './stack.js';
import { admin, balanceOf, collect, countOf, createAccount, kafka } from './support.js';

const ANA = 'Bearer token-da-ana-para-os-testes';
const SHARD_COUNT = 2;

/** Um serviço que os testes podem derrubar e subir de novo. */
interface Service {
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

/** Uma divisão completa do banco, com o próprio banco de dados. */
interface TestShard {
  db: pg.Pool;
  apiUrl: string;
  api: Service;
  fraud: Service;
  ledger: Service;
}

let shards: TestShard[];
let gateway: NestExpressApplication;
let http: ReturnType<typeof request>;
let transfers: Awaited<ReturnType<typeof collect>>;

beforeAll(async () => {
  await createTopics();
  const ports = [await freePort(), await freePort()];
  const urls = ports.map((port) => `http://127.0.0.1:${port}`);
  Object.assign(process.env, {
    SHARD_COUNT: String(SHARD_COUNT),
    SHARD_API_URLS: urls.join(','),
    OUTBOX_RELAY_ENABLED: 'true',
  });

  shards = [await loadShard(1, urls[0]!), await loadShard(2, urls[1]!)];
  await Promise.all(
    shards.flatMap(({ api, fraud, ledger }) => [api, fraud, ledger].map((it) => it.start())),
  );
  const { AppModule: Gateway } = await import('../gateway/src/app.module.js');
  gateway = await NestFactory.create<NestExpressApplication>(Gateway, { logger: false });
  await gateway.init();
  http = request(gateway.getHttpServer());
  transfers = await collect(
    `shard-1.${TOPICS.transfers}`,
    `shard-2.${TOPICS.transfers}`,
    `shard-2.${TOPICS.deadLetter}`,
  );
});

afterAll(async () => {
  await transfers?.stop();
  await gateway?.close();
  await Promise.all(
    (shards ?? []).flatMap(({ api, fraud, ledger }) => [api, fraud, ledger].map((s) => s.stop())),
  );
  await Promise.all((shards ?? []).map(({ db }) => db.end()));
  await admin.end();
});

describe('grupos de contas', () => {
  it('o banco de dados e o código calculam a mesma divisão', async () => {
    const ids = Array.from({ length: 1_000 }, () => randomUUID());
    const { rows } = await admin.query<{ id: string; group: number; shard: number }>(
      `SELECT id, get_byte(decode(md5(id::text), 'hex'), 0) AS "group",
              floor(get_byte(decode(md5(id::text), 'hex'), 0) * 3 / 256.0)::int + 1 AS shard
         FROM unnest($1::uuid[]) AS id`,
      [ids],
    );
    expect(rows).toEqual(ids.map((id) => ({ id, group: groupOf(id), shard: shardOf(id, 3) })));
  });

  it('ao dobrar as divisões, cada uma só se parte em duas', () => {
    const ids = Array.from({ length: 2_000 }, () => randomUUID());
    for (const id of ids) {
      expect(Math.ceil(shardOf(id, 8) / 2)).toBe(shardOf(id, 4));
    }
    expect(new Set(ids.map((id) => shardOf(id, 8))).size).toBe(8);
  });
});

describe('dinheiro entre divisões', () => {
  it('leva um Pix de uma divisão à outra e desfaz os dois lados no estorno', async () => {
    const ana = await accountIn(1, 'CUSTOMER', { balance: 100_000 });
    const bia = await accountIn(2, 'CUSTOMER', { balance: 0 });

    const key = randomUUID();
    const send = (status: number) =>
      http
        .post('/v1/pix')
        .set('Idempotency-Key', key)
        .set('X-Request-Id', 'pix-entre-divisoes')
        .send({ accountId: ana, destinationAccountId: bia, amountCents: 30_000 })
        .expect(status)
        .expect('X-Request-Id', 'pix-entre-divisoes');
    const { body: pix } = await send(201);
    await reaches(pix.id, 'SETTLED');
    expect(await balances(ana, bia)).toEqual(['70000 + 0', '30000 + 0']);

    const repeated = await send(200).expect('Idempotency-Replayed', 'true');
    expect(repeated.body.id).toBe(pix.id);

    // Cada divisão fecha sozinha: o que saiu de uma está em trânsito nela, e o inverso na outra.
    expect([await entries(1, pix.id), await entries(2, pix.id)]).toEqual([
      ['CUSTOMER DEBIT 30000', 'IN_TRANSIT CREDIT 30000'],
      ['CUSTOMER CREDIT 30000', 'IN_TRANSIT DEBIT 30000'],
    ]);
    expect(await statement(ana)).toEqual([`PIX DEBIT 30000 70000 ${bia}`]);
    expect(await statement(bia)).toEqual([`PIX CREDIT 30000 30000 ${ana}`]);

    const { id: refund } = await post(`/v1/transactions/${pix.id}/refund`);
    await reaches(refund, 'SETTLED');
    await reaches(pix.id, 'REFUNDED');
    expect(await balances(ana, bia)).toEqual(['100000 + 0', '0 + 0']);
    expect((await post(`/v1/transactions/${pix.id}/refund`, {}, 200)).id).toBe(refund);
    expect(await inTransit()).toBe(0);
  });

  it('lança a tarifa de uma compra na divisão do lojista e a devolve no estorno', async () => {
    const customer = await accountIn(2, 'CUSTOMER', { balance: 100_000 });
    const shop = await accountIn(1, 'MERCHANT');

    const purchase = await post(
      '/v1/transactions',
      paymentBody(customer, shop, { amountCents: 100_000 }),
    );
    await reaches(purchase.id, 'SETTLED');
    expect(await balances(customer, shop)).toEqual(['0 + 0', '97010 + 0']);
    expect([await entries(2, purchase.id), await entries(1, purchase.id)]).toEqual([
      ['CUSTOMER DEBIT 100000', 'IN_TRANSIT CREDIT 100000'],
      ['IN_TRANSIT DEBIT 100000', 'MERCHANT CREDIT 97010', 'PLATFORM_FEE CREDIT 2990'],
    ]);

    const { id: refund } = await post(`/v1/transactions/${purchase.id}/refund`);
    await reaches(refund, 'SETTLED');
    await reaches(purchase.id, 'REFUNDED');
    expect(await balances(customer, shop)).toEqual(['100000 + 0', '0 + 0']);
    expect(await inTransit()).toBe(0);
  });

  it('com o ledger do destino parado, o dinheiro espera em trânsito; conta bloqueada o devolve', async () => {
    const ana = await accountIn(1, 'CUSTOMER', { balance: 100_000 });
    const bia = await accountIn(2, 'CUSTOMER', { balance: 0 });
    const caio = await accountIn(2, 'CUSTOMER', { balance: 0 });
    await shards[1]!.ledger.stop();

    const toBia = await pix(ana, bia, 10_000);
    const toCaio = await pix(ana, caio, 20_000);
    await reaches(toBia, 'IN_TRANSIT');
    await reaches(toCaio, 'IN_TRANSIT');
    expect(await balances(ana, bia, caio)).toEqual(['70000 + 0', '0 + 0', '0 + 0']);
    expect(await inTransit()).toBe(30_000);
    const { body: health } = await http.get('/health').expect(200);
    expect(health.shards[0]).toMatchObject({ shard: 1, inTransit: { count: 2 } });

    // Caio é bloqueado com o dinheiro já a caminho.
    await shards[1]!.db.query(`UPDATE accounts SET status = 'FROZEN' WHERE id = $1`, [caio]);
    await shards[1]!.ledger.start();
    await reaches(toBia, 'SETTLED');
    await reaches(toCaio, 'RETURNED');
    expect(await balances(ana, bia, caio)).toEqual(['90000 + 0', '10000 + 0', '0 + 0']);
    expect(await statement(ana)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^PIX CREDIT 20000 /)]),
    );
    expect(await inTransit()).toBe(0);
  });

  it('não credita duas vezes a mesma transferência', async () => {
    const ana = await accountIn(1, 'CUSTOMER', { balance: 100_000 });
    const bia = await accountIn(2, 'CUSTOMER', { balance: 0 });
    const id = await pix(ana, bia, 10_000);
    await reaches(id, 'SETTLED');

    const about = (type: string) =>
      transfers.messages.filter(({ value }) => {
        const event = JSON.parse(value) as EventEnvelope;
        return event.event_type === type && event.payload.transaction_id === id;
      });
    await vi.waitFor(() => expect(about('TRANSFER_SETTLED')).toHaveLength(1), 15_000);
    const [sent] = about('TRANSFER_SENT');

    // O relay pode repetir o evento, com o mesmo event_id; um reenvio malfeito traria outro.
    const copy = randomUUID();
    const forged = JSON.stringify({ ...JSON.parse(sent!.value), event_id: copy });
    const producer = kafka.producer();
    await producer.connect();
    await producer.send({
      topic: sent!.topic,
      messages: [sent!.value, forged].map((value) => ({ key: sent!.key, value })),
    });
    await producer.disconnect();

    // Quando a segunda chega à DLQ, a primeira, que veio antes na mesma partição, já passou.
    await vi.waitFor(
      () =>
        expect(transfers.messages).toContainEqual(
          expect.objectContaining({ topic: `shard-2.${TOPICS.deadLetter}`, key: copy }),
        ),
      40_000,
    );
    expect(await balances(ana, bia)).toEqual(['90000 + 0', '10000 + 0']);
    expect(await inTransit()).toBe(0);
  });

  it('com Pix cruzados e estornos simultâneos, não cria nem perde um centavo', async () => {
    const OPENING = 10_000;
    const before = await deadlocks();
    const accounts = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        accountIn((i % SHARD_COUNT) + 1, 'CUSTOMER', { balance: OPENING }),
      ),
    );

    // Vizinhos estão em divisões diferentes: as distâncias ímpares atravessam, as pares não.
    const ids: string[] = [];
    for (const distance of [1, 2, 7, 13, 20]) {
      const sent = accounts.map((account, i) =>
        pix(account, accounts[(i + distance) % accounts.length]!, 10 * distance + i),
      );
      ids.push(...(await Promise.all(sent)));
    }
    await allSettled(ids, ids.length);

    const half = ids.filter((_, n) => n % 2 === 0);
    for (let from = 0; from < half.length; from += 50) {
      const wave = half.slice(from, from + 50);
      await Promise.all(wave.map((id) => post(`/v1/transactions/${id}/refund`)));
    }
    await allSettled(ids, ids.length - half.length, half.length);

    const totals = await Promise.all(
      shards.map(async ({ db }) => {
        const { rows } = await db.query<Record<'accounts' | 'total' | 'held' | 'matching', number>>(
          `SELECT COUNT(*)::int AS accounts, SUM(b.available_cents)::int AS total,
                  SUM(b.held_cents)::int AS held,
                  COUNT(*) FILTER (WHERE b.available_cents = $2 + l.balance)::int AS matching
             FROM account_balances b
             JOIN (SELECT account_id, SUM(CASE entry_type WHEN 'CREDIT' THEN amount_cents
                                                          ELSE -amount_cents END) AS balance
                     FROM ledger_entries GROUP BY 1) l USING (account_id)
            WHERE account_id = ANY($1)`,
          [accounts, OPENING],
        );
        return rows[0]!;
      }),
    );
    expect(totals.map(({ accounts: count }) => count)).toEqual([20, 20]);
    expect(totals.map(({ matching }) => matching)).toEqual([20, 20]);
    expect(totals.map(({ held }) => held)).toEqual([0, 0]);
    expect(totals[0]!.total + totals[1]!.total).toBe(40 * OPENING);
    expect(await inTransit()).toBe(0);
    expect((await deadlocks()) - before).toBe(0);
  });
});

describe('uma divisão fora do ar', () => {
  it('a outra segue atendendo, e o que ia para a parada chega quando ela volta', async () => {
    const ana = await accountIn(1, 'CUSTOMER', { balance: 100_000 });
    const dora = await accountIn(1, 'CUSTOMER', { balance: 0 });
    const bia = await accountIn(2, 'CUSTOMER', { balance: 0 });
    const stranger = await accountIn(2, 'CUSTOMER');
    await reaches(await pix(ana, bia, 1_000), 'SETTLED'); // a divisão 1 passa a conhecer a Bia

    await shards[1]!.api.stop();
    try {
      await reaches(await pix(ana, dora, 2_000), 'SETTLED', 1);
      const waiting = await pix(ana, bia, 3_000);
      await reaches(waiting, 'IN_TRANSIT', 1);

      // Sem nunca ter visto a conta, não dá para saber se ela existe nem de quem é.
      const refused = await post(
        '/v1/pix',
        { accountId: ana, destinationAccountId: stranger, amountCents: 4_000 },
        503,
      );
      expect(refused).toMatchObject({ code: 'SHARD_UNAVAILABLE' });
      expect(await balanceOf(ana, shards[0]!.db)).toBe('94000 + 0');

      const { body: down } = await http.get(`/v1/accounts/${bia}/balance`).expect(503);
      expect(down).toMatchObject({ code: 'SHARD_UNAVAILABLE' });
      await http.get(`/v1/transactions/${randomUUID()}`).expect(503); // pode estar na parada
      const { body: queue } = await http.get('/v1/reviews').set('Authorization', ANA).expect(200);
      expect(queue.unavailableShards).toEqual([2]);
      const { body: health } = await http.get('/health').expect(503);
      expect(health).toMatchObject({
        status: 'degraded',
        shards: [
          { shard: 1, status: 'ok' },
          { shard: 2, status: 'unavailable' },
        ],
      });

      await shards[1]!.api.start();
      await reaches(waiting, 'SETTLED');
    } finally {
      await shards[1]!.api.stop();
      await shards[1]!.api.start();
    }
    expect(await balances(ana, bia, dora)).toEqual(['94000 + 0', '4000 + 0', '2000 + 0']);
  });

  it('com só o banco de dados dela parado, não responde que a transação não existe', async () => {
    const [bia, caio] = [await accountIn(2, 'CUSTOMER'), await accountIn(2, 'CUSTOMER')];
    const id = await pix(bia, caio, 1_000);
    await reaches(id, 'SETTLED');

    await admin.query('ALTER DATABASE shard_2 WITH ALLOW_CONNECTIONS false');
    try {
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'shard_2'`,
      );
      const { body } = await http.get(`/v1/transactions/${id}`).expect(503);
      expect(body).toMatchObject({ code: 'SHARD_UNAVAILABLE' });
      const { body: queue } = await http.get('/v1/reviews').set('Authorization', ANA).expect(200);
      expect(queue.unavailableShards).toEqual([2]);
      await http.get('/health').expect(503);
    } finally {
      await admin.query('ALTER DATABASE shard_2 WITH ALLOW_CONNECTIONS true');
    }
    await reaches(id, 'SETTLED');
  });
});

describe('gateway', () => {
  it('junta as filas de revisão e leva a decisão à divisão certa', async () => {
    const payers = [await accountIn(1, 'CUSTOMER'), await accountIn(2, 'CUSTOMER')];
    const receiver = await accountIn(1, 'CUSTOMER', { balance: 0 });
    const amounts = [600_000, 700_000];
    const ids = await Promise.all(payers.map((payer, i) => pix(payer, receiver, amounts[i]!)));
    for (const id of ids) await reaches(id, 'FLAGGED');

    const review = (path: string) => http.get(path).set('Authorization', ANA);
    const { body: queue } = await review('/v1/reviews').expect(200);
    expect(queue.unavailableShards).toEqual([]);
    expect(queue.summary).toMatchObject({
      count: 2,
      amounts: [{ currency: 'BRL', amountCents: 1_300_000 }],
    });
    expect(queue.items.map(({ id }: { id: string }) => id).toSorted()).toEqual(ids.toSorted());
    const scores = queue.items.map(({ riskScore }: { riskScore: number }) => riskScore);
    expect(scores).toEqual(scores.toSorted((a: number, b: number) => b - a));

    await review(`/v1/reviews/${ids[1]}`).expect(200);
    const decide = (id: string, decision: string) =>
      http
        .post(`/v1/reviews/${id}/decision`)
        .set('Authorization', ANA)
        .send({ decision, reason: 'Conferido com o cliente' })
        .expect(200);
    await decide(ids[0]!, 'REJECT');
    await decide(ids[1]!, 'APPROVE');
    await reaches(ids[0]!, 'REJECTED');
    await reaches(ids[1]!, 'SETTLED');
    expect(await balances(...payers, receiver)).toEqual([
      '100000000 + 0',
      '99300000 + 0',
      '700000 + 0',
    ]);
  });

  it('identifica o analista e repassa as recusas das divisões sem alterá-las', async () => {
    expect((await http.get('/v1/me').set('Authorization', ANA).expect(200)).body).toEqual({
      name: 'ana',
    });
    await http.get('/v1/me').expect(401);
    await http.get('/v1/reviews').set('Authorization', 'Bearer outro').expect(401);
    await http.get('/v1/reviews?sort=xyz').set('Authorization', ANA).expect(400);
    await http.get('/v1/accounts/abc/balance').expect(400);
    await http.get(`/v1/accounts/${randomUUID()}/balance`).expect(404);
    await http.get(`/v1/transactions/${randomUUID()}`).expect(404);
    await post('/v1/pix', { accountId: 'abc' }, 400);
    await post('/v1/deposits', undefined, 400);

    const poor = await accountIn(2, 'CUSTOMER', { balance: 0 });
    const rich = await accountIn(1, 'CUSTOMER');
    const pixTo = (destinationAccountId: string) =>
      post('/v1/pix', { accountId: poor, destinationAccountId, amountCents: 100 }, 422);
    expect(await pixTo(rich)).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    const nobody = idIn(1);
    expect(await pixTo(nobody)).toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
  });

  it('não expõe as rotas internas, e uma divisão recusa contas das outras', async () => {
    const account = await accountIn(2, 'CUSTOMER');
    await http.get(`/internal/accounts/${account}`).expect(404);

    const direct = request(shards[0]!.apiUrl);
    await direct.get(`/internal/accounts/${account}`).expect(404);
    const { body } = await direct
      .post('/v1/deposits')
      .set('Idempotency-Key', randomUUID())
      .send({ accountId: account, amountCents: 1_000 })
      .expect(421);
    expect(body).toMatchObject({ code: 'WRONG_SHARD' });
  });
});

/** Cada divisão tem os próprios tópicos, com o prefixo dela. */
async function createTopics(): Promise<void> {
  const client = kafka.admin();
  await client.connect();
  const names = ['shard-1', 'shard-2'].flatMap((prefix) =>
    Object.values(TOPICS).map((topic) => `${prefix}.${topic}`),
  );
  await client.createTopics({ topics: names.map((topic) => ({ topic, numPartitions: 3 })) });
  await client.disconnect();
}

/**
 * Prepara o banco de dados e os serviços de uma divisão. Os serviços leem a configuração quando
 * são importados: por isso cada divisão importa a sua própria cópia deles.
 */
async function loadShard(id: number, apiUrl: string): Promise<TestShard> {
  const name = `shard_${id}`;
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE_DATABASE}`);
  const db = new pg.Pool({ connectionString: inDatabase(ADMIN_DATABASE_URL, name), max: 3 });
  db.on('error', () => {}); // há um teste que derruba o banco

  process.env.SHARD_ID = String(id);
  process.env.DATABASE_URL = inDatabase(TEST_ENV.DATABASE_URL, name);
  vi.resetModules();
  const { AppModule: Api } = await import('../transaction-api/src/app.module.js');
  const { configureApp } = await import('../transaction-api/src/app.setup.js');
  const { AppModule: FraudEngine } = await import('../fraud-engine/src/app.module.js');
  const { AppModule: LedgerService } = await import('../ledger-service/src/app.module.js');

  const consumer = (module: Type) =>
    service(() => NestFactory.createApplicationContext(module, { logger: false }));
  return {
    db,
    apiUrl,
    api: service(async () => {
      const app = await NestFactory.create<NestExpressApplication>(Api, { logger: false });
      configureApp(app);
      await app.listen(new URL(apiUrl).port, '127.0.0.1');
      return app;
    }),
    fraud: consumer(FraudEngine),
    ledger: consumer(LedgerService),
  };
}

function service(create: () => Promise<INestApplicationContext>): Service {
  let app: INestApplicationContext | undefined;
  return {
    start: async () => {
      app = await create();
    },
    stop: async () => {
      await app?.close();
      app = undefined;
    },
  };
}

function inDatabase(url: string, database: string): string {
  return Object.assign(new URL(url), { pathname: database }).href;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function dbOf(account: string): pg.Pool {
  return shards[shardOf(account, SHARD_COUNT) - 1]!.db;
}

/** Sorteia um id até cair um que seja da divisão pedida. */
function idIn(shard: number): string {
  let id: string;
  do id = randomUUID();
  while (shardOf(id, SHARD_COUNT) !== shard);
  return id;
}

function accountIn(shard: number, type: 'CUSTOMER' | 'MERCHANT', overrides: object = {}) {
  return createAccount(type, { ...overrides, id: idIn(shard), db: shards[shard - 1]!.db });
}

function balances(...accounts: string[]): Promise<string[]> {
  return Promise.all(accounts.map((account) => balanceOf(account, dbOf(account))));
}

async function post(path: string, body: object = {}, status = 201) {
  const response = await http
    .post(path)
    .set('Idempotency-Key', randomUUID())
    .send(body)
    .expect(status);
  return response.body;
}

async function pix(from: string, to: string, amountCents: number): Promise<string> {
  const { id } = await post('/v1/pix', {
    accountId: from,
    destinationAccountId: to,
    amountCents,
  });
  return id;
}

/** Espera a situação de uma transação, pelo gateway ou direto em uma divisão. */
function reaches(id: string, status: string, shard?: number): Promise<void> {
  const client = shard ? request(shards[shard - 1]!.apiUrl) : http;
  return vi.waitFor(
    async () => expect((await client.get(`/v1/transactions/${id}`)).body.status).toBe(status),
    30_000,
  );
}

/**
 * Espera estarem liquidadas `originals` operações entre as informadas e `refunds` estornos delas,
 * sem contar cópias. As duas contas são separadas: com um estorno entre divisões ainda a caminho,
 * a original segue liquidada na divisão de quem pagou, e a soma das duas fecharia antes de o
 * dinheiro chegar.
 */
function allSettled(ids: string[], originals: number, refunds = 0): Promise<void> {
  const settled = async (column: 'id' | 'original_transaction_id') => {
    const found = await Promise.all(
      shards.map(({ db }) =>
        countOf(
          `transactions WHERE status = 'SETTLED' AND NOT is_copy AND ${column} = ANY($1)`,
          [ids],
          db,
        ),
      ),
    );
    return found[0]! + found[1]!;
  };
  return vi.waitFor(async () => {
    expect([await settled('id'), await settled('original_transaction_id')]).toEqual([
      originals,
      refunds,
    ]);
  }, 40_000);
}

/** Lançamentos de uma transação em uma divisão. */
async function entries(shard: number, id: string): Promise<string[]> {
  const { rows } = await shards[shard - 1]!.db.query<{ entry: string }>(
    `SELECT concat_ws(' ', a.account_type, l.entry_type, l.amount_cents) AS entry
       FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
      WHERE l.transaction_id = $1 ORDER BY 1`,
    [id],
  );
  return rows.map(({ entry }) => entry);
}

async function statement(account: string): Promise<string[]> {
  const { body } = await http.get(`/v1/accounts/${account}/statement`).expect(200);
  return body.entries.map((entry: Record<string, unknown>) =>
    [
      entry.type,
      entry.direction,
      entry.amountCents,
      entry.balanceAfterCents,
      entry.counterparty,
    ].join(' '),
  );
}

/** Soma das contas de trânsito das divisões: só sobra o que ainda está no caminho. */
async function inTransit(): Promise<number> {
  const sums = await Promise.all(
    shards.map(async ({ db }) => {
      const { rows } = await db.query<{ balance: number }>(
        `SELECT COALESCE(SUM(CASE l.entry_type WHEN 'CREDIT' THEN l.amount_cents
                                               ELSE -l.amount_cents END), 0)::int AS balance
           FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
          WHERE a.account_type = 'IN_TRANSIT'`,
      );
      return rows[0]!.balance;
    }),
  );
  return sums.reduce((total, sum) => total + sum, 0);
}

async function deadlocks(): Promise<number> {
  const { rows } = await admin.query<{ total: number }>(
    `SELECT SUM(deadlocks)::int AS total FROM pg_stat_database WHERE datname LIKE 'shard\\_%'`,
  );
  return rows[0]!.total;
}
