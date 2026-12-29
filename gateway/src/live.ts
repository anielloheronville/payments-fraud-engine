import {
  addAmounts,
  addSettleTimes,
  emptySettleTimes,
  type KafkaQueues,
  type LiveSnapshot,
  type SettleTimes,
  type Waiting,
} from '@payments/shared';

type Series = LiveSnapshot['series'];

/**
 * Junta a tela "Ao vivo" das divisões em uma só. Cada divisão lê o relógio do próprio banco, e uma
 * pode já estar no intervalo seguinte: a soma é alinhada pelo horário e começa onde começa a série
 * mais nova.
 */
export function mergeLive(snapshots: LiveSnapshot[], unavailableShards: number[]): LiveSnapshot {
  const newest = snapshots.reduce((a, b) => (a.series.from >= b.series.from ? a : b));
  const from = Date.parse(newest.series.from);
  const bucketMs = newest.bucketSeconds * 1_000;
  const merged = (field: Exclude<keyof Series, 'from'>) =>
    newest.series[field].map((_, position) =>
      sum(
        snapshots.map(({ series }) => {
          const skipped = (from - Date.parse(series.from)) / bucketMs;
          return series[field][position + skipped] ?? 0;
        }),
      ),
    );
  const queues = snapshots.map((snapshot) => snapshot.queues);
  const kafka = queues.map((queue) => queue.kafka);

  return {
    at: snapshots
      .map(({ at }) => at)
      .toSorted()
      .at(-1)!,
    windowSeconds: newest.windowSeconds,
    bucketSeconds: newest.bucketSeconds,
    targetMs: newest.targetMs,
    series: {
      from: newest.series.from,
      received: merged('received'),
      settled: merged('settled'),
      measured: merged('measured'),
      onTime: merged('onTime'),
    },
    totals: {
      received: sum(snapshots.map(({ totals }) => totals.received)),
      settled: sum(snapshots.map(({ totals }) => totals.settled)),
      flagged: sum(snapshots.map(({ totals }) => totals.flagged)),
      rejected: sum(snapshots.map(({ totals }) => totals.rejected)),
      settledAmounts: addAmounts(...snapshots.map(({ totals }) => totals.settledAmounts)),
    },
    settleTimes: {
      boundsMs: newest.settleTimes.boundsMs,
      window: addTimes(snapshots.map(({ settleTimes }) => settleTimes.window)),
      recent: addTimes(snapshots.map(({ settleTimes }) => settleTimes.recent)),
    },
    reviewing: {
      count: sum(snapshots.map(({ reviewing }) => reviewing.count)),
      amounts: addAmounts(...snapshots.map(({ reviewing }) => reviewing.amounts)),
      oldestSeconds: Math.max(...snapshots.map(({ reviewing }) => reviewing.oldestSeconds)),
    },
    queues: {
      outbox: addWaiting(queues.map(({ outbox }) => outbox)),
      inTransit: addWaiting(queues.map(({ inTransit }) => inTransit)),
      // Sem o Kafka de uma divisão, a soma das outras pareceria a fila do banco inteiro.
      kafka: kafka.every((queue) => queue !== null) ? addKafka(kafka) : null,
    },
    unavailableShards,
  };
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function addTimes(parts: SettleTimes[]): SettleTimes {
  const total = emptySettleTimes();
  for (const part of parts) addSettleTimes(total, part);
  return total;
}

function addWaiting(parts: Waiting[]): Waiting {
  return {
    count: sum(parts.map(({ count }) => count)),
    oldestSeconds: Math.max(...parts.map(({ oldestSeconds }) => oldestSeconds)),
  };
}

function addKafka(parts: KafkaQueues[]): KafkaQueues {
  return {
    fraud: sum(parts.map(({ fraud }) => fraud)),
    ledger: sum(parts.map(({ ledger }) => ledger)),
    transfers: sum(parts.map(({ transfers }) => transfers)),
    deadLetters: sum(parts.map(({ deadLetters }) => deadLetters)),
  };
}
