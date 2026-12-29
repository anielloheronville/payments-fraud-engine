import { expect, it } from 'vitest';
import type { Language } from '@payments/shared/alerts';
import { type Notice, type Reading, START, watch, type WatchPolicy } from '../src/watch.js';
import { bank, DEAD_LETTERS, KAFKA_DOWN } from './support.js';

const POLICY: WatchPolicy = { minGapMs: 15_000, remindAfterMs: 300_000 };
const SECOND = 1_000;

/** Passa uma leitura a cada 2 s, como o vigia faz, e junta os avisos que saíram. */
function run(readings: Reading[], policy = POLICY, stepMs = 2 * SECOND, language: Language = 'pt') {
  let state = START;
  const notices: (Notice & { second: number })[] = [];
  readings.forEach((reading, index) => {
    const now = index * stepMs;
    const result = watch(state, stamped(reading, now), now, policy, language);
    state = result.state;
    if (result.notice) notices.push({ ...result.notice, second: now / SECOND });
  });
  return notices;
}
/** Cada leitura tem o seu horário: a mesma leitura duas vezes não conta de novo. */
const stamped = (reading: Reading, now: number): Reading =>
  'snapshot' in reading
    ? { snapshot: { ...reading.snapshot, at: new Date(now).toISOString() } }
    : reading;
const repeat = (reading: Reading, times: number) => Array.from({ length: times }, () => reading);

const healthy: Reading = { snapshot: bank() };
const kafkaDown: Reading = { snapshot: bank(KAFKA_DOWN) };
const deadLetters: Reading = { snapshot: bank(DEAD_LETTERS) };
const apiDown: Reading = { failure: 'sem conexão' };

it('com o banco saudável, não avisa nada', () => {
  expect(run(repeat(healthy, 30))).toEqual([]);
});

it('avisa de um problema crítico na segunda leitura seguida, com urgência', () => {
  const [notice, ...others] = run([healthy, kafkaDown, kafkaDown, kafkaDown]);
  expect(others).toEqual([]);
  expect(notice).toMatchObject({
    second: 4,
    urgency: 'critical',
    title: 'Kafka sem resposta',
    open: ['Kafka sem resposta'],
  });
  expect(notice!.text).toContain('Os pagamentos continuam sendo aceitos');
});

it('um problema que aparece em uma leitura só não vira aviso', () => {
  expect(run([healthy, kafkaDown, ...repeat(healthy, 10)])).toEqual([]);
});

it('um problema que pede atenção sem ser crítico sai com urgência menor', () => {
  const [notice] = run(repeat(deadLetters, 3));
  expect(notice).toMatchObject({ urgency: 'serious', title: 'Eventos na fila de erros' });
});

it('quando o problema acaba, avisa sem urgência e diz que não sobrou nenhum aberto', () => {
  const notices = run([...repeat(kafkaDown, 10), ...repeat(healthy, 6)]);
  expect(notices.map(({ title }) => title)).toEqual([
    'Kafka sem resposta',
    'Resolvido: Kafka sem resposta',
  ]);
  expect(notices[1]).toMatchObject({ urgency: 'resolved', open: [] });
  // Visto pela última vez aos 18 s, depois de aparecer no segundo 0.
  expect(notices[1]!.text).toBe('Durou 18 s.\nNenhum alerta aberto.');
});

it('o que muda logo depois de um aviso espera o intervalo e chega junto, em um aviso só', () => {
  const transit = { inTransit: { count: 2, oldestSeconds: 20 } };
  const more: Reading = {
    snapshot: bank({ ...KAFKA_DOWN, ...transit, outbox: { count: 9, oldestSeconds: 8 } }),
  };
  const notices = run([
    ...repeat(kafkaDown, 2),
    ...repeat(more, 8),
    ...repeat({ snapshot: bank(transit) }, 12),
  ]);
  expect(notices.map(({ second, urgency, title }) => ({ second, urgency, title }))).toEqual([
    { second: 2, urgency: 'critical', title: 'Kafka sem resposta' },
    // Os dois apareceram aos 6 s, mas o aviso anterior tinha saído aos 2 s.
    { second: 18, urgency: 'serious', title: 'Publicação atrasada (+1)' },
    { second: 34, urgency: 'resolved', title: 'Resolvido: Kafka sem resposta (+1)' },
  ]);
  expect(notices[1]!.text.split('\n')).toEqual([
    'Publicação atrasada. Há eventos esperando publicação há 8 s. Verifique o Kafka e a Transaction API.',
    expect.stringMatching(
      /^Dinheiro em trânsito parado\. Há dinheiro em trânsito entre divisões há 20 s/,
    ),
  ]);
  expect(notices[2]!.text.split('\n')).toEqual([
    'Resolvido: Kafka sem resposta. Durou 18 s.',
    'Resolvido: Publicação atrasada. Durou 14 s.',
    'Continua aberto: Dinheiro em trânsito parado.',
  ]);
});

it('um problema crítico não espera atrás de um aviso menor', () => {
  const notices = run([
    ...repeat(deadLetters, 2),
    ...repeat(
      { snapshot: bank({ ...DEAD_LETTERS, outbox: { count: 400, oldestSeconds: 45 } }) },
      10,
    ),
  ]);
  expect(notices.map(({ second, urgency, title }) => ({ second, urgency, title }))).toEqual([
    { second: 2, urgency: 'serious', title: 'Eventos na fila de erros' },
    // Apareceu aos 4 s e se confirmou aos 6 s, dentro do intervalo do aviso anterior.
    { second: 6, urgency: 'critical', title: 'Publicação atrasada' },
  ]);
});

it('um problema que abre e piora antes do aviso chega como aberto, já no nível mais grave', () => {
  const outbox = (count: number, oldestSeconds: number): Reading => ({
    snapshot: bank({ ...KAFKA_DOWN, outbox: { count, oldestSeconds } }),
  });
  const notices = run([
    ...repeat(kafkaDown, 2),
    ...repeat(outbox(40, 8), 2),
    ...repeat(outbox(400, 45), 8),
  ]);
  expect(notices).toHaveLength(2);
  // O aviso anterior já era urgente: este esperou o intervalo, e nele o problema piorou.
  expect(notices[1]).toMatchObject({
    second: 18,
    urgency: 'critical',
    title: 'Publicação atrasada',
  });
  expect(notices[1]!.items).toEqual([
    {
      kind: 'opened',
      key: 'outbox',
      title: 'Publicação atrasada',
      level: 'critical',
      text: 'Há eventos esperando publicação há 45 s. Verifique o Kafka e a Transaction API.',
    },
  ]);
});

it('lembra de um problema crítico que continua aberto, e só dele', () => {
  const both: Reading = {
    snapshot: bank({ ...KAFKA_DOWN, inTransit: { count: 2, oldestSeconds: 20 } }),
  };
  const notices = run(repeat(both, 400), { minGapMs: 15_000, remindAfterMs: 300_000 });
  expect(notices.map(({ second, title }) => ({ second, title }))).toEqual([
    { second: 2, title: 'Kafka sem resposta (+1)' },
    { second: 302, title: 'Continua: Kafka sem resposta' },
    { second: 602, title: 'Continua: Kafka sem resposta' },
  ]);
  expect(notices[1]).toMatchObject({ urgency: 'critical' });
  expect(notices[1]!.text).toMatch(/^Aberto há 5 min\. O Kafka não responde/);
});

it('com o lembrete desligado, um problema aberto avisa uma vez só', () => {
  const notices = run(repeat(kafkaDown, 400), { minGapMs: 15_000, remindAfterMs: 0 });
  expect(notices).toHaveLength(1);
});

it('sem conseguir ler a API, avisa que está cego e mantém os problemas que conhecia', () => {
  const notices = run([
    ...repeat(deadLetters, 3),
    ...repeat(apiDown, 12),
    ...repeat(deadLetters, 8),
  ]);
  expect(notices.map(({ title }) => title)).toEqual([
    'Eventos na fila de erros',
    'API sem resposta',
    'Resolvido: API sem resposta',
  ]);
  expect(notices[1]).toMatchObject({
    urgency: 'critical',
    open: ['API sem resposta', 'Eventos na fila de erros'],
  });
  expect(notices[1]!.text).toContain('(sem conexão)');
  // A fila de erros nunca foi dada como resolvida: ninguém viu que acabou.
  expect(notices[2]!.text).toContain('Continua aberto: Eventos na fila de erros.');
});

it('uma leitura que falha sozinha não vira aviso', () => {
  expect(run([healthy, apiDown, ...repeat(healthy, 10)])).toEqual([]);
});

it('em inglês, os avisos saem nos mesmos momentos, com os textos em inglês', () => {
  const readings = [...repeat(kafkaDown, 160), ...repeat(healthy, 8)];
  const [portuguese, english] = [run(readings), run(readings, POLICY, 2 * SECOND, 'en')];
  const moments = (notices: typeof english) =>
    notices.map(({ second, urgency }) => ({ second, urgency }));
  expect(moments(english)).toEqual(moments(portuguese));

  expect(english.map(({ title }) => title)).toEqual([
    'Kafka not responding',
    'Still open: Kafka not responding',
    'Resolved: Kafka not responding',
  ]);
  expect(english[0]!.text).toContain('Payments are still accepted');
  expect(english[1]!.text).toMatch(/^Open for 5 min\. Kafka is not responding\./);
  expect(english[2]!.text).toBe('Lasted 5 min.\nNo open alerts.');
});

it('em inglês, a falha de leitura e o que continua aberto também saem em inglês', () => {
  const blind: Reading = { failure: 'no connection' };
  const notices = run(
    [...repeat(deadLetters, 3), ...repeat(blind, 12), ...repeat(deadLetters, 8)],
    POLICY,
    2 * SECOND,
    'en',
  );
  expect(notices.map(({ title }) => title)).toEqual([
    'Events in the dead-letter queue',
    'API not responding',
    'Resolved: API not responding',
  ]);
  expect(notices[1]!.text).toBe(
    "The notifier cannot read the bank's status (no connection). Until it can, it sees no other problem.",
  );
  expect(notices[2]!.text).toContain('Still open: Events in the dead-letter queue.');
});
