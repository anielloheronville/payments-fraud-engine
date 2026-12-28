import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { RiskReason } from '@payments/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_ENV } from '../../test/stack.js';
import { admin, balanceOf, countOf, createAccount, insertTransaction } from '../../test/support.js';
import { validateEnv } from '../src/config.js';
import { startApi } from './support.js';

const ANA = 'token-da-ana-para-os-testes';
const BRUNO = 'token-do-bruno-para-os-testes';

const HIGH_AMOUNT: RiskReason = {
  rule: 'HIGH_AMOUNT',
  points: 50,
  observed: 600_000,
  limit: 500_000,
};
const VELOCITY_COUNT: RiskReason = { rule: 'VELOCITY_COUNT', points: 60, observed: 9, limit: 5 };

let app: NestExpressApplication;
let customer: string;
let merchant: string;

beforeAll(async () => {
  app = await startApi();
  customer = await createAccount('CUSTOMER');
  merchant = await createAccount('MERCHANT');
});

afterAll(async () => {
  await app?.close();
  await admin.end();
});

const get = (path: string, token = ANA) =>
  request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${token}`);

const decide = (id: string, body: object, token = ANA) =>
  request(app.getHttpServer())
    .post(`/v1/reviews/${id}/decision`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);

const flagged = (
  riskReasons = [HIGH_AMOUNT],
  options: { amount?: number; createdAt?: Date } = {},
) =>
  insertTransaction(customer, merchant, {
    amount: 600_000,
    ...options,
    status: 'FLAGGED',
    riskScore: Math.min(
      riskReasons.reduce((sum, { points }) => sum + points, 0),
      100,
    ),
    riskReasons,
  });

const statusOf = async (id: string) => {
  const { rows } = await admin.query('SELECT status FROM transactions WHERE id = $1', [id]);
  return rows[0].status as string;
};
const eventsFor = async (id: string) => {
  const { rows } = await admin.query(
    `SELECT * FROM outbox_events WHERE payload ->> 'transaction_id' = $1`,
    [id],
  );
  return rows;
};

describe('acesso', () => {
  it('exige um token de analista em todas as rotas', async () => {
    const { id } = await flagged();
    const http = request(app.getHttpServer());
    await http.get('/v1/me').expect(401);
    await http.get('/v1/reviews').expect(401);
    await http.get(`/v1/reviews/${id}`).expect(401);
    await http
      .post(`/v1/reviews/${id}/decision`)
      .send({ decision: 'APPROVE', reason: 'Cliente confirmou' })
      .expect(401);
    await get('/v1/me', 'token-que-nao-existe-na-lista').expect(401);
    await get('/v1/me', '').expect(401);
    expect(await statusOf(id)).toBe('FLAGGED');
  });

  it('identifica o analista pelo token', async () => {
    expect((await get('/v1/me').expect(200)).body).toEqual({ name: 'ana' });
    expect((await get('/v1/me', BRUNO).expect(200)).body).toEqual({ name: 'bruno' });
  });

  it('recusa configuração inválida sem mostrar o token no erro', () => {
    const load = (analysts: string) => () => validateEnv({ ...TEST_ENV, RISK_ANALYSTS: analysts });
    expect(load('ana:curto')).toThrow(/RISK_ANALYSTS/);
    expect(load('ana:curto')).not.toThrow(/curto/);
    expect(load('sem-nome-0123456789012345')).toThrow(/RISK_ANALYSTS/);
    expect(validateEnv({ ...TEST_ENV, RISK_ANALYSTS: undefined }).RISK_ANALYSTS).toEqual([]);
  });
});

describe('fila', () => {
  it('ordena por risco ou por espera, e filtra por regra', async () => {
    // Datas antigas deixam estas transações no começo da fila, seja o que for que já exista nela.
    const old = await flagged([HIGH_AMOUNT], { createdAt: new Date('2020-01-01T10:00:00Z') });
    const risky = await flagged([HIGH_AMOUNT, VELOCITY_COUNT], {
      createdAt: new Date('2020-01-01T11:00:00Z'),
    });
    // Sem pontuação e ainda mais antiga: não pode passar na frente das arriscadas.
    const unscored = await insertTransaction(customer, merchant, {
      status: 'FLAGGED',
      createdAt: new Date('2020-01-01T09:00:00Z'),
    });
    const ids = async (query: string) => {
      const { body } = await get(`/v1/reviews?${query}`).expect(200);
      return (body.items as { id: string }[]).map((item) => item.id);
    };

    expect((await ids('sort=risk'))[0]).toBe(risky.id);
    expect((await ids('sort=oldest')).slice(0, 3)).toEqual([unscored.id, old.id, risky.id]);
    const byVelocity = await ids('sort=oldest&rule=VELOCITY_COUNT');
    expect(byVelocity).toContain(risky.id);
    expect(byVelocity).not.toContain(old.id);

    await get('/v1/reviews?sort=valor').expect(400);
    await get('/v1/reviews?rule=OUTRA').expect(400);
  });

  it('resume a fila inteira, sem somar moedas diferentes', async () => {
    const summary = async () => (await get('/v1/reviews').expect(200)).body.summary;
    const amount = (body: { amounts: { currency: string; amountCents: number }[] }, code: string) =>
      body.amounts.find(({ currency }) => currency === code)?.amountCents ?? 0;

    const before = await summary();
    await flagged([HIGH_AMOUNT], { amount: 700_000 });
    const second = await flagged([HIGH_AMOUNT, VELOCITY_COUNT], { amount: 900_000 });
    await admin.query(`UPDATE transactions SET currency = 'USD' WHERE id = $1`, [second.id]);
    const after = await summary();

    expect(after.count - before.count).toBe(2);
    expect(after.multipleRules - before.multipleRules).toBe(1);
    expect(after.countByRule.HIGH_AMOUNT - before.countByRule.HIGH_AMOUNT).toBe(2);
    expect(after.countByRule.VELOCITY_COUNT - before.countByRule.VELOCITY_COUNT).toBe(1);
    expect(amount(after, 'BRL') - amount(before, 'BRL')).toBe(700_000);
    expect(amount(after, 'USD') - amount(before, 'USD')).toBe(900_000);
  });
});

describe('detalhe', () => {
  it('mostra os motivos e as compras da conta até a transação', async () => {
    const account = await createAccount('CUSTOMER');
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 5, 12, minute));
    const previous = await insertTransaction(account, merchant, {
      status: 'SETTLED',
      createdAt: at(0),
    });
    const suspect = await insertTransaction(account, merchant, {
      amount: 600_000,
      status: 'FLAGGED',
      riskScore: 50,
      riskReasons: [HIGH_AMOUNT],
      createdAt: at(1),
    });
    await insertTransaction(account, merchant, { createdAt: at(2) });

    const { body } = await get(`/v1/reviews/${suspect.id}`).expect(200);
    expect(body).toMatchObject({
      id: suspect.id,
      status: 'FLAGGED',
      type: 'PURCHASE',
      account,
      accountStatus: 'ACTIVE',
      counterparty: merchant,
      amountCents: 600_000,
      riskScore: 50,
      riskReasons: [HIGH_AMOUNT],
      decision: null,
    });
    expect(body.accountHistory.map((item: { id: string }) => item.id)).toEqual([
      suspect.id,
      previous.id,
    ]);
    expect(JSON.stringify(body)).not.toContain('tok_');
  });

  it('responde 404 para uma transação que não existe', async () => {
    await get(`/v1/reviews/${randomUUID()}`).expect(404);
    await get('/v1/reviews/nao-e-uuid').expect(400);
  });
});

describe('decisão', () => {
  it.each([
    ['APPROVE', 'APPROVED', 'payments.transactions.approved.v1'],
    ['REJECT', 'REJECTED', 'payments.transactions.rejected.v1'],
  ])('%s grava status, auditoria e evento', async (decision, status, topic) => {
    const { id, createdAt } = await flagged();
    const res = await decide(id, { decision, reason: '  Falei com o cliente  ' })
      .set('X-Request-Id', `revisao-${status}`)
      .expect(200);
    expect(res.body).toEqual({ id, status });
    expect(await statusOf(id)).toBe(status);

    const events = await eventsFor(id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      topic,
      message_key: customer,
      event_type: `TRANSACTION_${status}`,
      trace_id: `revisao-${status}`,
      payload: {
        transaction_id: id,
        amount_cents: 600_000,
        created_at: createdAt.toISOString(),
        risk_score: 50,
        risk_reasons: [HIGH_AMOUNT],
        decided_by: 'analyst:ana',
      },
    });
    // O motivo é texto livre: fica na auditoria e não sai para o Kafka.
    expect(JSON.stringify(events[0].payload)).not.toContain('Falei com');

    const { rows: audit } = await admin.query('SELECT * FROM audit_logs WHERE entity_id = $1', [
      id,
    ]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'MANUALLY_REVIEWED',
      actor_id: 'analyst:ana',
      old_state: { status: 'FLAGGED' },
      new_state: { status, reason: 'Falei com o cliente' },
    });

    const { body } = await get(`/v1/reviews/${id}`).expect(200);
    expect(body.decision).toMatchObject({ analyst: 'ana', reason: 'Falei com o cliente' });
  });

  it('devolve o valor reservado só na rejeição', async () => {
    const account = await createAccount('CUSTOMER', { balance: 30_000 });
    const pix = { type: 'PIX' as const, status: 'FLAGGED', riskScore: 50 };
    const rejected = await insertTransaction(account, merchant, pix);
    const approved = await insertTransaction(account, merchant, pix);
    expect(await balanceOf(account)).toBe('10000 + 20000');

    const reason = 'Falei com o cliente';
    await decide(rejected.id, { decision: 'REJECT', reason }).expect(200);
    await decide(rejected.id, { decision: 'REJECT', reason }).expect(409);
    await decide(approved.id, { decision: 'APPROVE', reason }).expect(200);
    expect(await balanceOf(account)).toBe('20000 + 10000');
  });

  it('aceita uma só decisão quando dois analistas decidem ao mesmo tempo', async () => {
    const { id } = await flagged();
    const reason = 'Decisão simultânea';
    const responses = await Promise.all([
      decide(id, { decision: 'APPROVE', reason }, ANA),
      decide(id, { decision: 'REJECT', reason }, BRUNO),
      decide(id, { decision: 'APPROVE', reason }, BRUNO),
      decide(id, { decision: 'REJECT', reason }, ANA),
    ]);

    expect(responses.map(({ status }) => status).sort((a, b) => a - b)).toEqual([
      200, 409, 409, 409,
    ]);
    const winner = responses.find(({ status }) => status === 200)!;
    expect(await statusOf(id)).toBe(winner.body.status);
    expect(await eventsFor(id)).toHaveLength(1);
    expect(await countOf('audit_logs WHERE entity_id = $1', [id])).toBe(1);
  });

  it.each(['PENDING', 'APPROVED', 'SETTLED', 'REJECTED'])(
    'recusa decidir uma transação %s',
    async (status) => {
      const { id } = await insertTransaction(customer, merchant, { status });
      const res = await decide(id, { decision: 'APPROVE', reason: 'Tentativa' }).expect(409);
      expect(res.body.code).toBe('NOT_AWAITING_REVIEW');
      expect(await statusOf(id)).toBe(status);
      expect(await eventsFor(id)).toHaveLength(0);
    },
  );

  it('responde 404 para uma transação que não existe', async () => {
    await decide(randomUUID(), { decision: 'REJECT', reason: 'Não existe' }).expect(404);
  });

  it.each([
    ['sem motivo', { decision: 'APPROVE' }],
    ['motivo só com espaços', { decision: 'APPROVE', reason: '          ' }],
    ['decisão desconhecida', { decision: 'TALVEZ', reason: 'Motivo válido' }],
    ['cartão no motivo', { decision: 'REJECT', reason: 'Cartão 4111 1111 1111 1111 roubado' }],
    ['cartão após quebra de linha', { decision: 'REJECT', reason: 'Cartão\n4111-1111-1111-1111' }],
    ['campo a mais', { decision: 'APPROVE', reason: 'Motivo válido', analyst: 'bruno' }],
  ])('recusa %s', async (_, body) => {
    const { id } = await flagged();
    await decide(id, body).expect(400);
    expect(await statusOf(id)).toBe('FLAGGED');
  });
});
