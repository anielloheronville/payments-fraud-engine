import { expect, it } from 'vitest';
import type { LiveSnapshot } from '../src/live.js';
import { assess, settledWithin } from '../src/live-status.js';
import { count, duration, percent } from '../src/text.js';

const BOUNDS = [500, 1_000, 3_000, 10_000];
type Queues = LiveSnapshot['queues'];

/** Dez minutos de banco saudável: 10 operações por segundo, todas liquidadas em meio segundo. */
function bank(changes: {
  settled?: number[];
  received?: number[];
  onTime?: number;
  queues?: Partial<Queues>;
  unavailableShards?: number[];
}): LiveSnapshot {
  const steady = Array.from({ length: 120 }, () => 50);
  const settled = changes.settled ?? steady;
  const measured = settled.slice(-12).reduce((sum, value) => sum + value, 0);
  const times = (count: number, onTime: number) => ({
    measured: count,
    onTime: Math.round(count * onTime),
    histogram: [Math.round(count * onTime), 0, 0, count - Math.round(count * onTime), 0],
  });
  return {
    at: '2026-01-01T12:10:00.000Z',
    windowSeconds: 600,
    bucketSeconds: 5,
    targetMs: 3_000,
    series: {
      from: '2026-01-01T12:00:00.000Z',
      received: changes.received ?? steady,
      settled,
      measured: settled,
      onTime: settled,
    },
    totals: { received: 6_000, settled: 6_000, flagged: 0, rejected: 0, settledAmounts: [] },
    settleTimes: {
      boundsMs: BOUNDS,
      window: times(6_000, 1),
      recent: times(measured, changes.onTime ?? 1),
    },
    reviewing: { count: 0, amounts: [], oldestSeconds: 0 },
    queues: {
      outbox: { count: 0, oldestSeconds: 0 },
      inTransit: { count: 0, oldestSeconds: 0 },
      kafka: { fraud: 0, ledger: 0, transfers: 0, deadLetters: 0 },
      ...changes.queues,
    },
    unavailableShards: changes.unavailableShards,
  };
}
const kafka = (queues: Partial<NonNullable<Queues['kafka']>>) => ({
  kafka: { fraud: 0, ledger: 0, transfers: 0, deadLetters: 0, ...queues },
});
const quietFor = (buckets: number) =>
  Array.from({ length: 120 }, (_, index) => (index < 120 - buckets ? 50 : 0));
const texts = (snapshot: LiveSnapshot) => assess(snapshot).alerts.map(({ text }) => text);

it('com tudo liquidado no prazo e sem fila, está no prazo', () => {
  const result = assess(bank({}));
  expect(result).toMatchObject({ level: 'good', title: 'No prazo', alerts: [], bottleneck: null });
  expect(result.onTime).toMatchObject({ share: 1, period: 'recent' });
  expect(result.rate).toBe(10);
});

it('abaixo da meta, avisa do atraso e aponta a etapa em que mais se espera', () => {
  const result = assess(bank({ onTime: 0.8, queues: kafka({ fraud: 12, ledger: 500 }) }));
  expect(result).toMatchObject({ level: 'serious', title: 'Atrasando' });
  // 500 eventos a 10 por segundo: 50 s de fila, menos o segundo que a confirmação explica.
  expect(result.bottleneck).toMatchObject({ key: 'ledger', count: 500, delaySeconds: 49 });
  expect(result.alerts[0]!.text).toContain('Só 80% das operações do último minuto');
  expect(result.alerts[0]!.text).toContain('Ledger (500 eventos)');
});

it('com evento parado no outbox, a espera está na publicação, por menor que seja a fila', () => {
  // O Kafka mostra mais eventos, mas são o que um segundo de movimento explica.
  const result = assess(
    bank({
      onTime: 0.6,
      queues: { outbox: { count: 9, oldestSeconds: 3 }, ...kafka({ fraud: 18, ledger: 19 }) },
    }),
  );
  expect(result.bottleneck).toMatchObject({ key: 'outbox', delaySeconds: 2 });
  expect(result.alerts[0]!.text).toContain('Publicação no Kafka (9 eventos)');
});

it('com o banco parado, a etapa a verificar é a de maior fila', () => {
  const result = assess(
    bank({ settled: quietFor(8), queues: kafka({ fraud: 40, ledger: 900, transfers: 60 }) }),
  );
  expect(result.bottleneck).toMatchObject({ key: 'ledger', delaySeconds: Infinity });
});

it('atraso sem fila diz que não há fila agora', () => {
  expect(texts(bank({ onTime: 0.9 }))[0]).toContain('Nenhuma etapa acumula fila agora.');
});

it('uma fila que o movimento de um segundo explica não é gargalo', () => {
  // O Kafka só sabe o que foi confirmado, uma vez por segundo: a 10/s, até 10 é esperado.
  const result = assess(bank({ queues: kafka({ fraud: 15 }) }));
  expect(result).toMatchObject({ level: 'good', bottleneck: null });
  expect(result.stages.find(({ key }) => key === 'fraud')!.delaySeconds).toBeLessThan(1);
});

it('sem nenhuma liquidação e com fila, é falha, com a etapa a verificar', () => {
  const result = assess(bank({ settled: quietFor(6), queues: kafka({ ledger: 1_200 }) }));
  expect(result).toMatchObject({ level: 'critical', title: 'Com falha' });
  expect(result.alerts[0]!.text).toBe(
    'Nada foi liquidado há 30 s, e há 1.200 eventos esperando. Verifique esta etapa: Ledger.',
  );
  // A falha explica o atraso: um aviso só.
  expect(result.alerts).toHaveLength(1);
  // O número de destaque passa a ser o tempo parado, e não o percentual de antes da parada.
  expect(result.halted).toEqual({ seconds: 30, waiting: 1_200 });
  expect(assess(bank({})).halted).toBeNull();
});

it('uma operação que acabou de chegar com o banco parado não é falha', () => {
  const nothing = Array.from({ length: 120 }, () => 0);
  const result = assess(
    bank({
      settled: nothing,
      received: [...nothing.slice(1), 1],
      queues: { outbox: { count: 1, oldestSeconds: 0 }, ...kafka({ fraud: 1 }) },
    }),
  );
  expect(result.alerts).toEqual([]);
  expect(result.level).not.toBe('critical');
});

it('Kafka ou divisão fora do ar é falha', () => {
  expect(assess(bank({ queues: { kafka: null } }))).toMatchObject({ level: 'critical' });
  expect(texts(bank({ queues: { kafka: null } }))[0]).toContain('O Kafka não responde');
  expect(texts(bank({ unavailableShards: [2] }))[0]).toContain('A divisão 2 do banco está fora');
  expect(texts(bank({ unavailableShards: [2, 3] }))[0]).toContain('As divisões 2, 3 do banco');
  expect(assess(bank({ unavailableShards: [] })).level).toBe('good');
});

it('evento parado no outbox pede atenção e, depois de meio minuto, é falha', () => {
  const waiting = (oldestSeconds: number) =>
    assess(bank({ queues: { outbox: { count: 3, oldestSeconds } } }));
  expect(waiting(2).level).toBe('good');
  expect(waiting(6)).toMatchObject({ level: 'serious', title: 'Atenção' });
  expect(waiting(40)).toMatchObject({ level: 'critical', title: 'Com falha' });
  expect(waiting(40).alerts[0]!.text).toContain('há 40 s');
});

it('dinheiro em trânsito parado e evento na DLQ pedem atenção', () => {
  const transit = bank({ queues: { inTransit: { count: 2, oldestSeconds: 12 } } });
  expect(assess(transit)).toMatchObject({ level: 'serious', title: 'Atenção' });
  expect(texts(bank({ queues: kafka({ deadLetters: 1 }) }))).toEqual([
    '1 evento está na fila de erros (DLQ): não foram processados e precisam de análise.',
  ]);
});

it('cada problema tem uma chave que não muda com os números do texto', () => {
  const keys = (snapshot: LiveSnapshot) => assess(snapshot).alerts.map(({ key }) => key);
  const waiting = (oldestSeconds: number) =>
    bank({ onTime: 0.5, queues: { outbox: { count: 3, oldestSeconds }, kafka: null } });
  expect(keys(waiting(40))).toEqual(['kafka', 'outbox', 'late']);
  expect(keys(waiting(8))).toEqual(['kafka', 'outbox', 'late']);
  expect(assess(waiting(8)).alerts[0]).toMatchObject({ title: 'Kafka sem resposta' });
});

it('sem movimento não é problema', () => {
  const nothing = Array.from({ length: 120 }, () => 0);
  const empty = bank({ settled: nothing, received: nothing });
  empty.totals = { ...empty.totals, received: 0, settled: 0 };
  empty.settleTimes.window = { measured: 0, onTime: 0, histogram: [0, 0, 0, 0, 0] };
  expect(assess(empty)).toMatchObject({ level: 'idle', title: 'Sem movimento', onTime: null });
});

it('sem liquidação no último minuto, mostra o prazo da janela inteira', () => {
  expect(assess(bank({ settled: quietFor(12) })).onTime).toMatchObject({ period: 'window' });
});

it('diz em quanto tempo ficou pronta cada parte das operações', () => {
  const times = { measured: 100, onTime: 90, histogram: [50, 30, 10, 9, 1] };
  expect(settledWithin(times, BOUNDS, 0.5)).toBe(500);
  expect(settledWithin(times, BOUNDS, 0.95)).toBe(10_000);
  expect(settledWithin(times, BOUNDS, 1)).toBe(Infinity);
});

it('nunca arredonda o prazo para cima', () => {
  expect(percent(0.9996)).toBe('99,9%');
  expect(percent(0.949)).toBe('94,9%');
  expect(percent(1)).toBe('100%');
});

it('em inglês, os problemas são os mesmos e só os textos mudam', () => {
  const stopped = bank({
    settled: quietFor(6),
    queues: { kafka: null, outbox: { count: 1_200, oldestSeconds: 40 } },
  });
  const [portuguese, english] = [assess(stopped), assess(stopped, 'en')];
  const rules = ({ alerts, level, halted }: typeof english) => ({
    level,
    halted,
    alerts: alerts.map(({ key, level }) => ({ key, level })),
  });
  expect(rules(english)).toEqual(rules(portuguese));

  expect(english.title).toBe('Failing');
  expect(english.alerts.map(({ title }) => title)).toEqual([
    'Kafka not responding',
    'Settlement stalled',
    'Publishing delayed',
  ]);
  expect(english.alerts.map(({ text }) => text)).toEqual([
    'Kafka is not responding. Payments are still accepted and stay in the database until it is back.',
    'Nothing has been settled for 30 s, and 1,200 events are waiting. Check this step: Publishing to Kafka.',
    'Events have been waiting to be published for 40 s. Check Kafka and the Transaction API.',
  ]);
});

it('em inglês, diz o atraso, a etapa de maior espera e a fila de erros', () => {
  expect(assess(bank({}), 'en').title).toBe('On time');
  const late = assess(bank({ onTime: 0.8, queues: kafka({ fraud: 12, ledger: 500 }) }), 'en');
  expect(late).toMatchObject({ title: 'Running late', bottleneck: { label: 'Ledger' } });
  expect(late.alerts[0]).toMatchObject({
    title: 'Settling late',
    text: 'Only 80% of the transactions in the last minute settled on time. The longest wait is at this step: Ledger (500 events).',
  });
  const dead = (deadLetters: number) =>
    assess(bank({ queues: kafka({ deadLetters }) }), 'en').alerts[0]!.text;
  expect(dead(1)).toBe(
    '1 event is in the dead-letter queue (DLQ): it was not processed and needs a look.',
  );
  expect(dead(3)).toContain('3 events are in the dead-letter queue (DLQ): they were not');
  expect(assess(bank({ unavailableShards: [2, 3] }), 'en').alerts[0]!.text).toBe(
    'Shards 2, 3 of the bank are down. Their numbers are not in the totals.',
  );
});

it('escreve números e tempos do jeito de cada idioma', () => {
  expect([count(1_200), count(1_200, 'en')]).toEqual(['1.200', '1,200']);
  expect([count(2.5), count(2.5, 'en')]).toEqual(['2,5', '2.5']);
  expect([percent(0.9996), percent(0.9996, 'en')]).toEqual(['99,9%', '99.9%']);
  expect([duration(200), duration(200, 'en')]).toEqual(['3 min', '3 min']);
  expect([duration(90_000), duration(90_000, 'en')]).toEqual(['1 dia', '1 day']);
  expect([duration(200_000), duration(200_000, 'en')]).toEqual(['2 dias', '2 days']);
});
