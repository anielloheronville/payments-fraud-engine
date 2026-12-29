import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LiveSnapshot } from '@payments/shared/alerts';

type Queues = LiveSnapshot['queues'];

/** Dez minutos de banco saudável: 10 operações por segundo, todas liquidadas no prazo. */
export function bank(queues: Partial<Queues> = {}, at = 0): LiveSnapshot {
  const steady = Array.from({ length: 120 }, () => 50);
  const times = { measured: 600, onTime: 600, histogram: [600, 0, 0, 0, 0] };
  return {
    at: new Date(Date.UTC(2026, 0, 1, 12) + at).toISOString(),
    windowSeconds: 600,
    bucketSeconds: 5,
    targetMs: 3_000,
    series: {
      from: '2026-01-01T11:50:00.000Z',
      received: steady,
      settled: steady,
      measured: steady,
      onTime: steady,
    },
    totals: { received: 6_000, settled: 6_000, flagged: 0, rejected: 0, settledAmounts: [] },
    settleTimes: { boundsMs: [500, 1_000, 3_000, 10_000], window: times, recent: times },
    reviewing: { count: 0, amounts: [], oldestSeconds: 0 },
    queues: {
      outbox: { count: 0, oldestSeconds: 0 },
      inTransit: { count: 0, oldestSeconds: 0 },
      kafka: { fraud: 0, ledger: 0, transfers: 0, deadLetters: 0 },
      ...queues,
    },
  };
}

/** O Kafka fora do ar: um problema crítico. */
export const KAFKA_DOWN: Partial<Queues> = { kafka: null };
/** Eventos na fila de erros: um problema que pede atenção, sem ser crítico. */
export const DEAD_LETTERS: Partial<Queues> = {
  kafka: { fraud: 0, ledger: 0, transfers: 0, deadLetters: 3 },
};

export interface Received {
  path: string;
  authorization: string | undefined;
  body: unknown;
}

/** Um servidor HTTP de mentira, que guarda o que recebeu e responde o que o teste mandar. */
export async function fakeServer(
  answer: (request: Received) => { status: number; body?: unknown },
): Promise<{ url: string; received: Received[]; close: () => Promise<void> }> {
  const received: Received[] = [];
  const server: Server = createServer((request, response) => {
    void read(request).then((text) => {
      const entry: Received = {
        path: request.url ?? '',
        authorization: request.headers.authorization,
        body: text === '' ? undefined : (JSON.parse(text) as unknown),
      };
      received.push(entry);
      const { status, body } = answer(entry);
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function read(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
}
