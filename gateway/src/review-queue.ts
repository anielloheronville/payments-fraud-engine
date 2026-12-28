import { REVIEW_QUEUE_LIMIT } from '@payments/shared';

/** As partes da fila de revisão que o gateway precisa conhecer para juntar as das divisões. */
interface QueueItem {
  id: string;
  riskScore: number;
  createdAt: string;
}

export interface ReviewQueue {
  summary: {
    count: number;
    multipleRules: number;
    oldestCreatedAt: string | null;
    amounts: { currency: string; amountCents: number }[];
    countByRule: Record<string, number>;
  };
  items: QueueItem[];
}

export interface MergedQueue extends ReviewQueue {
  /** Divisões que não responderam: as transações delas não estão na fila. */
  unavailableShards: number[];
}

const byAge = (a: QueueItem, b: QueueItem) =>
  a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
const byRisk = (a: QueueItem, b: QueueItem) => b.riskScore - a.riskScore || byAge(a, b);

/**
 * Junta as filas das divisões em uma só. Cada uma manda os seus primeiros itens já em ordem, então
 * os primeiros da fila inteira estão com certeza entre eles.
 */
export function mergeQueues(
  queues: ReviewQueue[],
  sort: unknown,
  unavailableShards: number[],
): MergedQueue {
  const summaries = queues.map(({ summary }) => summary);
  const oldest = summaries.flatMap(({ oldestCreatedAt }) => oldestCreatedAt ?? []).toSorted();
  return {
    summary: {
      count: sum(summaries.map(({ count }) => count)),
      multipleRules: sum(summaries.map(({ multipleRules }) => multipleRules)),
      oldestCreatedAt: oldest[0] ?? null,
      amounts: Object.entries(
        addUp(
          summaries.flatMap(({ amounts }) =>
            amounts.map(({ currency, amountCents }): [string, number] => [currency, amountCents]),
          ),
        ),
      ).map(([currency, amountCents]) => ({ currency, amountCents })),
      countByRule: addUp(summaries.flatMap(({ countByRule }) => Object.entries(countByRule))),
    },
    items: queues
      .flatMap(({ items }) => items)
      .toSorted(sort === 'oldest' ? byAge : byRisk)
      .slice(0, REVIEW_QUEUE_LIMIT),
    unavailableShards,
  };
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function addUp(entries: [string, number][]): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const [name, value] of entries) totals[name] = (totals[name] ?? 0) + value;
  return totals;
}
