import type { Language } from './language.js';
import type { Alert, Assessment, Stage } from './live-status.js';
import { count, duration, percent } from './text.js';

type Period = NonNullable<Assessment['onTime']>['period'];

/**
 * O que as regras de alerta dizem, em cada idioma. As regras decidem o que é problema; aqui só se
 * escreve. A tela e o vigia usam as mesmas frases, cada um no idioma que escolher.
 */
export interface AlertPhrases {
  /** Nome curto de cada problema, para o histórico e para a notificação. */
  titles: Record<Alert['key'], string>;
  stages: Record<Stage['key'], string>;
  /** A situação do banco em poucas palavras, no alto da tela. */
  status: Record<'failing' | 'late' | 'attention' | 'nothingSettled' | 'idle' | 'onTime', string>;
  /** Completa "das operações ...": o último minuto ou a janela inteira. */
  periods: Record<Period, string>;
  shards(missing: number[]): string;
  kafka: string;
  /** `whole` quando nada foi liquidado na janela inteira, e não só há algum tempo. */
  stalled(quiet: { seconds: number; whole: boolean }, waiting: number, stage: string): string;
  outbox(seconds: number): string;
  transit(seconds: number): string;
  late(share: number, period: Period, bottleneck: { label: string; count: number } | null): string;
  deadLetters(events: number): string;
  /** O texto do aviso de resolvido: quanto tempo o problema durou. */
  lasted(seconds: number): string;
}

const plural = (language: Language) => (value: number, one: string, many: string) =>
  `${count(value, language)} ${value === 1 ? one : many}`;

function portuguese(): AlertPhrases {
  const some = plural('pt');
  const periods = { recent: 'do último minuto', window: 'dos últimos 10 minutos' };
  return {
    titles: {
      api: 'API sem resposta',
      shards: 'Divisão fora do ar',
      kafka: 'Kafka sem resposta',
      stalled: 'Liquidação parada',
      outbox: 'Publicação atrasada',
      transit: 'Dinheiro em trânsito parado',
      late: 'Fora do prazo',
      deadLetters: 'Eventos na fila de erros',
    },
    stages: {
      outbox: 'Publicação no Kafka',
      fraud: 'Antifraude',
      ledger: 'Ledger',
      transfers: 'Avisos entre divisões',
    },
    status: {
      failing: 'Com falha',
      late: 'Atrasando',
      attention: 'Atenção',
      nothingSettled: 'Nada liquidado ainda',
      idle: 'Sem movimento',
      onTime: 'No prazo',
    },
    periods,
    shards: (missing) =>
      missing.length === 1
        ? `A divisão ${missing[0]} do banco está fora do ar. Os números dela não entram na soma.`
        : `As divisões ${missing.join(', ')} do banco estão fora do ar. Os números delas não entram na soma.`,
    kafka:
      'O Kafka não responde. Os pagamentos continuam sendo aceitos e ficam guardados no banco até ele voltar.',
    stalled: ({ seconds, whole }, waiting, stage) => {
      const since = whole ? `nos últimos ${duration(seconds)}` : `há ${duration(seconds)}`;
      return `Nada foi liquidado ${since}, e há ${some(waiting, 'evento esperando', 'eventos esperando')}. Verifique esta etapa: ${stage}.`;
    },
    outbox: (seconds) =>
      `Há eventos esperando publicação há ${duration(seconds)}. Verifique o Kafka e a Transaction API.`,
    transit: (seconds) =>
      `Há dinheiro em trânsito entre divisões há ${duration(seconds)}. Verifique o ledger da divisão de destino.`,
    late: (share, period, bottleneck) => {
      const where = bottleneck
        ? `A maior espera está nesta etapa: ${bottleneck.label} (${some(bottleneck.count, 'evento', 'eventos')}).`
        : 'Nenhuma etapa acumula fila agora.';
      return `Só ${percent(share)} das operações ${periods[period]} ficaram no prazo. ${where}`;
    },
    deadLetters: (events) =>
      `${some(events, 'evento está', 'eventos estão')} na fila de erros (DLQ): não foram processados e precisam de análise.`,
    lasted: (seconds) => `Durou ${duration(seconds)}.`,
  };
}

function english(): AlertPhrases {
  const some = plural('en');
  const lasting = (seconds: number) => duration(seconds, 'en');
  const periods = { recent: 'in the last minute', window: 'in the last 10 minutes' };
  return {
    titles: {
      api: 'API not responding',
      shards: 'Shard down',
      kafka: 'Kafka not responding',
      stalled: 'Settlement stalled',
      outbox: 'Publishing delayed',
      transit: 'Money in transit stuck',
      late: 'Settling late',
      deadLetters: 'Events in the dead-letter queue',
    },
    stages: {
      outbox: 'Publishing to Kafka',
      fraud: 'Fraud check',
      ledger: 'Ledger',
      transfers: 'Notices between shards',
    },
    status: {
      failing: 'Failing',
      late: 'Running late',
      attention: 'Attention',
      nothingSettled: 'Nothing settled yet',
      idle: 'No activity',
      onTime: 'On time',
    },
    periods,
    shards: (missing) =>
      missing.length === 1
        ? `Shard ${missing[0]} of the bank is down. Its numbers are not in the totals.`
        : `Shards ${missing.join(', ')} of the bank are down. Their numbers are not in the totals.`,
    kafka:
      'Kafka is not responding. Payments are still accepted and stay in the database until it is back.',
    stalled: ({ seconds, whole }, waiting, stage) => {
      const since = whole ? `in the last ${lasting(seconds)}` : `for ${lasting(seconds)}`;
      return `Nothing has been settled ${since}, and ${some(waiting, 'event is waiting', 'events are waiting')}. Check this step: ${stage}.`;
    },
    outbox: (seconds) =>
      `Events have been waiting to be published for ${lasting(seconds)}. Check Kafka and the Transaction API.`,
    transit: (seconds) =>
      `Money has been in transit between shards for ${lasting(seconds)}. Check the ledger of the destination shard.`,
    late: (share, period, bottleneck) => {
      const where = bottleneck
        ? `The longest wait is at this step: ${bottleneck.label} (${some(bottleneck.count, 'event', 'events')}).`
        : 'No step has a queue right now.';
      return `Only ${percent(share, 'en')} of the transactions ${periods[period]} settled on time. ${where}`;
    },
    deadLetters: (events) =>
      events === 1
        ? '1 event is in the dead-letter queue (DLQ): it was not processed and needs a look.'
        : `${count(events, 'en')} events are in the dead-letter queue (DLQ): they were not processed and need a look.`,
    lasted: (seconds) => `Lasted ${lasting(seconds)}.`,
  };
}

export const ALERT_PHRASES: Record<Language, AlertPhrases> = {
  pt: portuguese(),
  en: english(),
};
