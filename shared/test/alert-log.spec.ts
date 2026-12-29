import { expect, it } from 'vitest';
import { type AlertLog, EMPTY_LOG, track } from '../src/alert-log.js';
import type { Alert } from '../src/live-status.js';

const kafka: Alert = {
  key: 'kafka',
  title: 'Kafka sem resposta',
  level: 'critical',
  text: 'O Kafka não responde.',
};
const outbox = (seconds: number): Alert => ({
  key: 'outbox',
  title: 'Publicação atrasada',
  level: seconds >= 30 ? 'critical' : 'serious',
  text: `Há eventos esperando publicação há ${seconds} s.`,
});

/** Uma leitura a cada 2 s, como a tela faz. Devolve o registro e os avisos de cada leitura. */
function read(readings: Alert[][], from: AlertLog = EMPTY_LOG) {
  let log = from;
  const fresh = readings.map((alerts, index) => {
    const next = track(log, alerts, `leitura-${index}`, 1_000_000 + index * 2_000);
    log = next.log;
    return next.fresh.map(({ kind, key }) => `${kind}:${key}`);
  });
  return { log, fresh };
}

it('avisa na segunda leitura seguida com o problema, e uma vez só', () => {
  const { log, fresh } = read([[kafka], [kafka], [kafka], [kafka]]);
  expect(fresh).toEqual([[], ['opened:kafka'], [], []]);
  expect(log.events).toMatchObject([
    { kind: 'opened', key: 'kafka', level: 'critical', text: 'O Kafka não responde.' },
  ]);
});

it('o que some antes de se confirmar não vira aviso', () => {
  const { log, fresh } = read([[kafka], [], [], [kafka], []]);
  expect(fresh.flat()).toEqual([]);
  expect(log.events).toEqual([]);
});

it('a mesma leitura, vista de novo, não conta', () => {
  const first = track(EMPTY_LOG, [kafka], 'a', 1_000);
  const again = track(first.log, [kafka], 'a', 3_000);
  expect(again.log).toBe(first.log);
  expect(again.fresh).toEqual([]);
});

it('o texto pode mudar a cada leitura sem virar outro aviso', () => {
  const { fresh } = read([[outbox(6)], [outbox(8)], [outbox(10)], [outbox(12)]]);
  expect(fresh.flat()).toEqual(['opened:outbox']);
});

it('avisa quando o problema piora, e não quando alivia', () => {
  const { log, fresh } = read([[outbox(6)], [outbox(8)], [outbox(31)], [outbox(33)], [outbox(9)]]);
  expect(fresh).toEqual([[], ['opened:outbox'], ['worsened:outbox'], [], []]);
  expect(log.events[0]).toMatchObject({ kind: 'worsened', level: 'critical' });
});

it('um problema que oscila não é dado como resolvido nem avisado de novo', () => {
  const { fresh } = read([[kafka], [kafka], [], [], [], [], [kafka], [kafka], []]);
  expect(fresh.flat()).toEqual(['opened:kafka']);
});

it('depois de cinco leituras sem o problema, avisa que acabou e quanto durou', () => {
  const { log, fresh } = read([[kafka], [kafka], [kafka], [], [], [], [], []]);
  expect(fresh.at(-1)).toEqual(['resolved:kafka']);
  // Da primeira à última leitura com o problema: 4 s. A espera pela confirmação não entra.
  expect(log.events[0]).toMatchObject({ kind: 'resolved', title: 'Kafka sem resposta' });
  expect(log.events[0]!.text).toBe('Durou 4 s.');
  // Se voltar, é um problema novo.
  expect(read([[kafka], [kafka]], log).fresh.flat()).toEqual(['opened:kafka']);
});

it('diz quanto o problema durou no idioma pedido', () => {
  let log = EMPTY_LOG;
  [[kafka], [kafka], [kafka], [], [], [], [], []].forEach((alerts, index) => {
    log = track(log, alerts, `leitura-${index}`, 1_000_000 + index * 2_000, 'en').log;
  });
  expect(log.events[0]).toMatchObject({ kind: 'resolved', text: 'Lasted 4 s.' });
});

it('acompanha cada problema por conta própria', () => {
  const { fresh } = read([[kafka], [kafka, outbox(6)], [outbox(8)], [outbox(9)]]);
  expect(fresh).toEqual([[], ['opened:kafka'], ['opened:outbox'], []]);
});

it('guarda os avisos do mais novo para o mais antigo, até um limite', () => {
  const cycle = [[kafka], [kafka], [], [], [], [], []];
  const { log } = read(Array.from({ length: 20 }, () => cycle).flat());
  expect(log.events).toHaveLength(30);
  expect(log.events[0]!.kind).toBe('resolved');
  expect(log.events[0]!.at).toBeGreaterThan(log.events[1]!.at);
});
