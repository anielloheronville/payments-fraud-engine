import { REVIEW_QUEUE_LIMIT } from '@payments/shared';
import { expect, it } from 'vitest';
import { mergeQueues, type ReviewQueue } from '../src/review-queue.js';

function queue(items: [id: string, riskScore: number, minute: number][]): ReviewQueue {
  const waiting = items.map(([id, riskScore, minute]) => ({
    id,
    riskScore,
    createdAt: new Date(Date.UTC(2026, 0, 1, 12, minute)).toISOString(),
  }));
  return {
    summary: {
      count: items.length,
      multipleRules: 1,
      oldestCreatedAt: waiting.map(({ createdAt }) => createdAt).toSorted()[0] ?? null,
      amounts: items.length > 0 ? [{ currency: 'BRL', amountCents: 1_000 }] : [],
      countByRule: { HIGH_AMOUNT: items.length },
    },
    items: waiting,
  };
}

const ids = ({ items }: ReviewQueue) => items.map(({ id }) => id);
const first = queue([
  ['a', 90, 30],
  ['b', 40, 10],
]);
const second = queue([
  ['c', 70, 5],
  ['d', 40, 5],
]);

it('soma os resumos e mantém a ordem pedida entre as divisões', () => {
  const merged = mergeQueues([first, second], 'risk', []);
  expect(ids(merged)).toEqual(['a', 'c', 'd', 'b']);
  expect(merged.summary).toEqual({
    count: 4,
    multipleRules: 2,
    oldestCreatedAt: '2026-01-01T12:05:00.000Z',
    amounts: [{ currency: 'BRL', amountCents: 2_000 }],
    countByRule: { HIGH_AMOUNT: 4 },
  });
  expect(ids(mergeQueues([first, second], 'oldest', []))).toEqual(['c', 'd', 'b', 'a']);
});

it('mostra uma página do mesmo tamanho, com os primeiros de todas as filas', () => {
  const full = (prefix: string, score: number) =>
    queue(Array.from({ length: REVIEW_QUEUE_LIMIT }, (_, n) => [`${prefix}${n}`, score - n, n]));
  const merged = mergeQueues([full('x', 100), full('y', 60)], 'risk', []);
  expect(merged.items).toHaveLength(REVIEW_QUEUE_LIMIT);
  expect(merged.items.filter(({ id }) => id.startsWith('y'))).toHaveLength(5);
});

it('aceita filas vazias e informa as divisões que faltam', () => {
  const merged = mergeQueues([queue([])], 'risk', [2]);
  expect(merged).toMatchObject({
    summary: { count: 0, oldestCreatedAt: null, amounts: [] },
    items: [],
    unavailableShards: [2],
  });
});
