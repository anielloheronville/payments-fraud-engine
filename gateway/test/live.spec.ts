import { emptySettleTimes, type LiveSnapshot, SETTLE_TIME_BOUNDS_MS } from '@payments/shared';
import { expect, it } from 'vitest';
import { mergeLive } from '../src/live.js';

const start = Date.UTC(2026, 0, 1, 12);

/** Uma divisão com quatro intervalos de 5 s; `late` atrasa o relógio dela em intervalos. */
function snapshot(received: number[], late = 0, parts: Partial<LiveSnapshot> = {}): LiveSnapshot {
  const times = { ...emptySettleTimes(), measured: 10, onTime: 9 };
  times.histogram[2] = 9;
  times.histogram[10] = 1;
  return {
    at: new Date(start + (4 - late) * 5_000).toISOString(),
    windowSeconds: 20,
    bucketSeconds: 5,
    targetMs: 3_000,
    series: {
      from: new Date(start - late * 5_000).toISOString(),
      received,
      settled: received.map((count) => count - 1),
      measured: received,
      onTime: received.map((count) => count - 1),
    },
    totals: {
      received: 10,
      settled: 6,
      flagged: 2,
      rejected: 1,
      settledAmounts: [{ currency: 'BRL', amountCents: 1_000 }],
    },
    settleTimes: { boundsMs: SETTLE_TIME_BOUNDS_MS, window: times, recent: times },
    reviewing: {
      count: 2,
      amounts: [{ currency: 'BRL', amountCents: 500 }],
      oldestSeconds: 40 + late,
    },
    queues: {
      outbox: { count: 3, oldestSeconds: 1 + late },
      inTransit: { count: 1, oldestSeconds: 2 },
      kafka: { fraud: 5, ledger: 4, transfers: 1, deadLetters: 0 },
    },
    ...parts,
  };
}

it('soma as divisões', () => {
  const merged = mergeLive([snapshot([1, 2, 3, 4]), snapshot([10, 20, 30, 40])], []);
  expect(merged.series).toEqual({
    from: new Date(start).toISOString(),
    received: [11, 22, 33, 44],
    settled: [9, 20, 31, 42],
    measured: [11, 22, 33, 44],
    onTime: [9, 20, 31, 42],
  });
  expect(merged.totals).toEqual({
    received: 20,
    settled: 12,
    flagged: 4,
    rejected: 2,
    settledAmounts: [{ currency: 'BRL', amountCents: 2_000 }],
  });
  expect(merged.settleTimes.recent).toMatchObject({ measured: 20, onTime: 18 });
  expect(merged.settleTimes.window.histogram[2]).toBe(18);
  expect(merged.settleTimes.window.histogram[10]).toBe(2);
  expect(merged.reviewing).toEqual({
    count: 4,
    amounts: [{ currency: 'BRL', amountCents: 1_000 }],
    oldestSeconds: 40,
  });
  expect(merged.queues).toEqual({
    outbox: { count: 6, oldestSeconds: 1 },
    inTransit: { count: 2, oldestSeconds: 2 },
    kafka: { fraud: 10, ledger: 8, transfers: 2, deadLetters: 0 },
  });
  expect(merged).toMatchObject({ windowSeconds: 20, bucketSeconds: 5, targetMs: 3_000 });
  expect(merged.unavailableShards).toEqual([]);
});

it('alinha pelo horário as divisões que leram em intervalos diferentes', () => {
  const ahead = snapshot([1, 2, 3, 4]);
  const behind = snapshot([10, 20, 30, 40], 1); // começa e termina um intervalo antes
  for (const merged of [mergeLive([ahead, behind], []), mergeLive([behind, ahead], [])]) {
    expect(merged.series.from).toBe(ahead.series.from);
    expect(merged.series.received).toEqual([21, 32, 43, 4]);
    expect(merged.at).toBe(ahead.at);
    // A espera mais longa vale para o banco inteiro.
    expect(merged.queues.outbox.oldestSeconds).toBe(2);
    expect(merged.reviewing.oldestSeconds).toBe(41);
  }
});

it('não mostra a fila do Kafka pela metade e informa as divisões que faltam', () => {
  const noKafka = snapshot([1, 2, 3, 4]);
  noKafka.queues.kafka = null;
  const merged = mergeLive([snapshot([1, 2, 3, 4]), noKafka], [3]);
  expect(merged.queues.kafka).toBeNull();
  expect(merged.queues.outbox.count).toBe(6);
  expect(merged.unavailableShards).toEqual([3]);
});
