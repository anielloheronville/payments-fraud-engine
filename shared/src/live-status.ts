import type { LiveSnapshot, SettleTimes } from './live.js';
import { count, duration, percent } from './text.js';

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
const plural = (value: number, one: string, many: string) =>
  `${count(value)} ${value === 1 ? one : many}`;

/**
 * Lê a tela do jeito que quem opera o banco leria: primeiro o que está parado, depois o que está
 * atrasado, e em qual etapa a fila se forma.
 */
export function assess(snapshot: LiveSnapshot): Assessment {
  const { series, queues, settleTimes, totals, bucketSeconds } = snapshot;
  const buckets = (seconds: number) => Math.ceil(seconds / bucketSeconds);
  // O último intervalo ainda está em andamento: fica fora das médias.
  const rate = sum(series.settled.slice(-buckets(RATE_SECONDS) - 1, -1)) / RATE_SECONDS;

  // O Kafka só mostra o que cada serviço já confirmou, o que acontece uma vez por segundo: até um
  // segundo de movimento aparece como fila sem ser. Dez eventos ou menos, nem com o banco parado.
  const consumer = (key: Stage['key'], label: string, count: number): Stage => ({
    key,
    label,
    count,
    delaySeconds: count > 10 ? Math.max(0, count / rate - 1) : 0,
  });
  const stages: Stage[] = [
    {
      key: 'outbox',
      label: 'Publicação no Kafka',
      count: queues.outbox.count,
      // O relay publica a cada meio segundo: até um segundo de espera é o normal.
      delaySeconds: Math.max(0, queues.outbox.oldestSeconds - 1),
    },
    consumer('fraud', 'Antifraude', queues.kafka?.fraud ?? 0),
    consumer('ledger', 'Ledger', queues.kafka?.ledger ?? 0),
    consumer('transfers', 'Avisos entre divisões', queues.kafka?.transfers ?? 0),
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
  const add = (key: Alert['key'], title: string, level: Alert['level'], text: string) =>
    alerts.push({ key, title, level, text });

  const missing = snapshot.unavailableShards ?? [];
  if (missing.length > 0) {
    add(
      'shards',
      'Divisão fora do ar',
      'critical',
      missing.length === 1
        ? `A divisão ${missing[0]} do banco está fora do ar. Os números dela não entram na soma.`
        : `As divisões ${missing.join(', ')} do banco estão fora do ar. Os números delas não entram na soma.`,
    );
  }
  if (!queues.kafka) {
    add(
      'kafka',
      'Kafka sem resposta',
      'critical',
      'O Kafka não responde. Os pagamentos continuam sendo aceitos e ficam guardados no banco até ele voltar.',
    );
  }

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
    const since =
      lastSettled < 0
        ? `nos últimos ${duration(snapshot.windowSeconds)}`
        : `há ${duration(quietSeconds)}`;
    add(
      'stalled',
      'Liquidação parada',
      'critical',
      `Nada foi liquidado ${since}, e há ${plural(waiting, 'evento esperando', 'eventos esperando')}. Verifique esta etapa: ${(bottleneck ?? largest).label}.`,
    );
  }

  const [outboxSlow, outboxStuck] = OUTBOX_SECONDS;
  if (queues.outbox.oldestSeconds >= outboxSlow) {
    add(
      'outbox',
      'Publicação atrasada',
      queues.outbox.oldestSeconds >= outboxStuck ? 'critical' : 'serious',
      `Há eventos esperando publicação há ${duration(queues.outbox.oldestSeconds)}. Verifique o Kafka e a Transaction API.`,
    );
  }
  const [transitSlow, transitStuck] = TRANSIT_SECONDS;
  if (queues.inTransit.oldestSeconds >= transitSlow) {
    add(
      'transit',
      'Dinheiro em trânsito parado',
      queues.inTransit.oldestSeconds >= transitStuck ? 'critical' : 'serious',
      `Há dinheiro em trânsito entre divisões há ${duration(queues.inTransit.oldestSeconds)}. Verifique o ledger da divisão de destino.`,
    );
  }

  const period: 'recent' | 'window' = settleTimes.recent.measured > 0 ? 'recent' : 'window';
  const times = settleTimes[period];
  const onTime =
    times.measured > 0 ? { share: times.onTime / times.measured, times, period } : null;
  const late = onTime !== null && onTime.share < OBJECTIVE;
  if (late && !stalled) {
    const where = bottleneck
      ? `A maior espera está nesta etapa: ${bottleneck.label} (${plural(bottleneck.count, 'evento', 'eventos')}).`
      : 'Nenhuma etapa acumula fila agora.';
    add(
      'late',
      'Fora do prazo',
      'serious',
      `Só ${percent(onTime.share)} das operações ${PERIODS[period]} ficaram no prazo. ${where}`,
    );
  }

  const deadLetters = queues.kafka?.deadLetters ?? 0;
  if (deadLetters > 0) {
    add(
      'deadLetters',
      'Eventos na fila de erros',
      'serious',
      `${plural(deadLetters, 'evento está', 'eventos estão')} na fila de erros (DLQ): não foram processados e precisam de análise.`,
    );
  }

  alerts.sort((a, b) => Number(b.level === 'critical') - Number(a.level === 'critical'));
  const result = { onTime, alerts, halted, stages, bottleneck, rate };
  if (alerts.some(({ level }) => level === 'critical')) {
    return { ...result, level: 'critical', title: 'Com falha' };
  }
  if (alerts.length > 0) {
    return { ...result, level: 'serious', title: late ? 'Atrasando' : 'Atenção' };
  }
  if (!onTime) {
    const title = totals.received > 0 || waiting > 0 ? 'Nada liquidado ainda' : 'Sem movimento';
    return { ...result, level: 'idle', title };
  }
  return { ...result, level: 'good', title: 'No prazo' };
}

export const PERIODS = { recent: 'do último minuto', window: 'dos últimos 10 minutos' };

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
