import { ALERT_PHRASES } from './alert-phrases.js';
import type { Language } from './language.js';
import type { LiveSnapshot, SettleTimes } from './live.js';

/** Meta: esta parte das operações deve ser liquidada no prazo. */
export const OBJECTIVE = 0.95;

/** Um evento parado por este tempo já merece atenção; pelo segundo, é uma falha. */
const OUTBOX_SECONDS = [5, 30] as const;
const TRANSIT_SECONDS = [10, 60] as const;
/** Sem nenhuma liquidação por este tempo, com eventos esperando, o sistema parou. */
const STALLED_SECONDS = 15;
const RATE_SECONDS = 30;

export type Level = 'good' | 'serious' | 'critical' | 'idle';

export interface Alert {
  /** O mesmo problema mantém a chave enquanto durar, ainda que os números do texto mudem. */
  key: 'api' | 'shards' | 'kafka' | 'stalled' | 'outbox' | 'transit' | 'late' | 'deadLetters';
  /** Nome curto do problema, para o histórico e para a notificação. */
  title: string;
  level: 'serious' | 'critical';
  text: string;
}

export interface Stage {
  key: 'outbox' | 'fraud' | 'ledger' | 'transfers';
  label: string;
  count: number;
  /**
   * Quanto um evento espera nesta etapa além do normal dela, em segundos. Infinito quando há fila
   * e nada foi liquidado: não há ritmo com que estimar.
   */
  delaySeconds: number;
}

export interface Assessment {
  level: Level;
  title: string;
  /** Parte das operações liquidadas no prazo: do último minuto ou, sem nada nele, da janela. */
  onTime: { share: number; times: SettleTimes; period: 'recent' | 'window' } | null;
  alerts: Alert[];
  /**
   * Há quanto tempo nada é liquidado, com eventos esperando. Nessa hora o percentual no prazo
   * engana: só conta o que foi liquidado antes da parada.
   */
  halted: { seconds: number; waiting: number } | null;
  /** Etapas por onde o pagamento passa, com os eventos que esperam em cada uma. */
  stages: Stage[];
  bottleneck: Stage | null;
  /** Liquidações por segundo no último meio minuto. */
  rate: number;
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/**
 * Lê a tela do jeito que quem opera o banco leria: primeiro o que está parado, depois o que está
 * atrasado, e em qual etapa a fila se forma. O idioma só muda os textos, nunca o que é problema.
 */
export function assess(snapshot: LiveSnapshot, language: Language = 'pt'): Assessment {
  const phrases = ALERT_PHRASES[language];
  const { series, queues, settleTimes, totals, bucketSeconds } = snapshot;
  const buckets = (seconds: number) => Math.ceil(seconds / bucketSeconds);
  // O último intervalo ainda está em andamento: fica fora das médias.
  const rate = sum(series.settled.slice(-buckets(RATE_SECONDS) - 1, -1)) / RATE_SECONDS;

  // O Kafka só mostra o que cada serviço já confirmou, o que acontece uma vez por segundo: até um
  // segundo de movimento aparece como fila sem ser. Dez eventos ou menos, nem com o banco parado.
  const consumer = (key: Stage['key'], count: number): Stage => ({
    key,
    label: phrases.stages[key],
    count,
    delaySeconds: count > 10 ? Math.max(0, count / rate - 1) : 0,
  });
  const stages: Stage[] = [
    {
      key: 'outbox',
      label: phrases.stages.outbox,
      count: queues.outbox.count,
      // O relay publica a cada meio segundo: até um segundo de espera é o normal.
      delaySeconds: Math.max(0, queues.outbox.oldestSeconds - 1),
    },
    consumer('fraud', queues.kafka?.fraud ?? 0),
    consumer('ledger', queues.kafka?.ledger ?? 0),
    consumer('transfers', queues.kafka?.transfers ?? 0),
  ];
  const waiting = sum(stages.map((stage) => stage.count));
  const largest = stages.reduce((a, b) => (b.count > a.count ? b : a));
  // Com o banco parado, mais de uma etapa fica sem estimativa: vale a de maior fila.
  const slowest = stages.reduce((a, b) =>
    b.delaySeconds > a.delaySeconds || (b.delaySeconds === a.delaySeconds && b.count > a.count)
      ? b
      : a,
  );
  const bottleneck = slowest.delaySeconds >= 1 ? slowest : null;

  const alerts: Alert[] = [];
  const add = (key: Alert['key'], level: Alert['level'], text: string) =>
    alerts.push({ key, title: phrases.titles[key], level, text });

  const missing = snapshot.unavailableShards ?? [];
  if (missing.length > 0) add('shards', 'critical', phrases.shards(missing));
  if (!queues.kafka) add('kafka', 'critical', phrases.kafka);

  // Quem acabou de chegar ainda pode estar a caminho: só é parada se a fila for maior que isso.
  const arriving = sum(series.received.slice(-2));
  const quiet = series.settled.slice(-buckets(STALLED_SECONDS) - 1);
  const stalled = sum(quiet) === 0 && waiting > 3 * arriving;
  const lastSettled = series.settled.findLastIndex((settled) => settled > 0);
  const quietSeconds =
    lastSettled < 0
      ? snapshot.windowSeconds
      : (series.settled.length - 1 - lastSettled) * bucketSeconds;
  const halted = stalled ? { seconds: quietSeconds, waiting } : null;
  if (stalled) {
    const quietFor = { seconds: quietSeconds, whole: lastSettled < 0 };
    add('stalled', 'critical', phrases.stalled(quietFor, waiting, (bottleneck ?? largest).label));
  }

  const [outboxSlow, outboxStuck] = OUTBOX_SECONDS;
  if (queues.outbox.oldestSeconds >= outboxSlow) {
    add(
      'outbox',
      queues.outbox.oldestSeconds >= outboxStuck ? 'critical' : 'serious',
      phrases.outbox(queues.outbox.oldestSeconds),
    );
  }
  const [transitSlow, transitStuck] = TRANSIT_SECONDS;
  if (queues.inTransit.oldestSeconds >= transitSlow) {
    add(
      'transit',
      queues.inTransit.oldestSeconds >= transitStuck ? 'critical' : 'serious',
      phrases.transit(queues.inTransit.oldestSeconds),
    );
  }

  const period: 'recent' | 'window' = settleTimes.recent.measured > 0 ? 'recent' : 'window';
  const times = settleTimes[period];
  const onTime =
    times.measured > 0 ? { share: times.onTime / times.measured, times, period } : null;
  const late = onTime !== null && onTime.share < OBJECTIVE;
  if (late && !stalled) add('late', 'serious', phrases.late(onTime.share, period, bottleneck));

  const deadLetters = queues.kafka?.deadLetters ?? 0;
  if (deadLetters > 0) add('deadLetters', 'serious', phrases.deadLetters(deadLetters));

  alerts.sort((a, b) => Number(b.level === 'critical') - Number(a.level === 'critical'));
  const result = { onTime, alerts, halted, stages, bottleneck, rate };
  if (alerts.some(({ level }) => level === 'critical')) {
    return { ...result, level: 'critical', title: phrases.status.failing };
  }
  if (alerts.length > 0) {
    const title = late ? phrases.status.late : phrases.status.attention;
    return { ...result, level: 'serious', title };
  }
  if (!onTime) {
    const moving = totals.received > 0 || waiting > 0;
    const title = moving ? phrases.status.nothingSettled : phrases.status.idle;
    return { ...result, level: 'idle', title };
  }
  return { ...result, level: 'good', title: phrases.status.onTime };
}

/**
 * Em quanto tempo ficou pronta esta parte das operações: o limite da faixa em que ela se completa.
 * Infinito quando só se completa acima da última faixa.
 */
export function settledWithin(times: SettleTimes, boundsMs: number[], share: number): number {
  let seen = 0;
  for (const [slot, bound] of boundsMs.entries()) {
    seen += times.histogram[slot] ?? 0;
    if (seen >= share * times.measured) return bound;
  }
  return Infinity;
}
