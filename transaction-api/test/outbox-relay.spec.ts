import type { NestExpressApplication } from '@nestjs/platform-express';
import type { EventEnvelope } from '@payments/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { compose } from '../../test/stack.js';
import { admin, collect, countOf, createAccount } from '../../test/support.js';
import { paymentBody, postPayment, startApi } from './support.js';

// O ConfigModule lê o ambiente ao ser importado, então o relay é ligado antes dos imports.
vi.hoisted(() => {
  process.env.OUTBOX_RELAY_ENABLED = 'true';
});

const apps: NestExpressApplication[] = [];
let created: Awaited<ReturnType<typeof collect>>;
let merchant: string;

beforeAll(async () => {
  // Duas instâncias da API, cada uma com o seu relay, como em produção.
  apps.push(await startApi(), await startApi());
  merchant = await createAccount('MERCHANT');
  created = await collect('payments.transactions.created.v1');
});

afterAll(async () => {
  await created?.stop();
  await Promise.all(apps.map((app) => app.close()));
  await admin.end();
});

const receivedFor = (account: string) =>
  created.messages
    .filter((message) => message.key === account)
    .map(({ partition, value }) => ({ partition, event: JSON.parse(value) as EventEnvelope }));
const pendingFor = (account: string) =>
  countOf('outbox_events WHERE message_key = $1 AND published_at IS NULL', [account]);

describe('relay do outbox', () => {
  it('publica o evento no formato combinado', async () => {
    const account = await createAccount('CUSTOMER');
    const { body } = await postPayment(apps[0]!, paymentBody(account, merchant), 'pedido-relay')
      .set('X-Request-Id', 'trace-relay')
      .expect(201);

    await vi.waitFor(() => expect(receivedFor(account)).toHaveLength(1), 30_000);
    expect(receivedFor(account)[0]!.event).toEqual({
      event_id: expect.any(String),
      event_type: 'TRANSACTION_CREATED',
      event_version: '1.1',
      trace_id: 'trace-relay',
      occurred_at: expect.any(String),
      payload: {
        transaction_id: body.id,
        type: 'PURCHASE',
        idempotency_key: 'pedido-relay',
        account_id: account,
        counterparty_id: merchant,
        merchant_id: merchant,
        amount_cents: 150_000,
        currency: 'BRL',
        payment_token: 'tok_visa_9f8e7d6c5b4a',
        card_brand: 'visa',
        card_last4: '4242',
        card_bin: '411111',
        client_ip_hash: null,
        created_at: body.createdAt,
      },
    });
    await vi.waitFor(async () => expect(await pendingFor(account)).toBe(0), 10_000);
  });

  it('com dois relays ativos, publica cada evento uma vez e na ordem da conta', async () => {
    const account = await createAccount('CUSTOMER');
    const ids: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const res = await postPayment(apps[i % 2]!, paymentBody(account, merchant)).expect(201);
      ids.push(res.body.id);
    }

    await vi.waitFor(async () => expect(await pendingFor(account)).toBe(0), 30_000);
    await vi.waitFor(() => expect(receivedFor(account).length).toBeGreaterThanOrEqual(40), 30_000);
    const messages = receivedFor(account);
    expect(messages.map((message) => message.event.payload.transaction_id)).toEqual(ids);
    expect(new Set(messages.map((message) => message.partition)).size).toBe(1);
  });

  it('com o Kafka fora do ar, aceita pagamentos e publica quando ele volta', async () => {
    const account = await createAccount('CUSTOMER');
    compose('stop', 'kafka');
    try {
      for (let i = 0; i < 3; i += 1) {
        await postPayment(apps[0]!, paymentBody(account, merchant)).expect(201);
      }
      expect(await pendingFor(account)).toBe(3);
    } finally {
      compose('up', '-d', '--wait', 'kafka');
    }

    await vi.waitFor(async () => expect(await pendingFor(account)).toBe(0), 60_000);
    await vi.waitFor(() => {
      const events = receivedFor(account).map((message) => message.event.event_id);
      expect(new Set(events).size).toBe(3);
    }, 30_000);
  }, 150_000);
});
