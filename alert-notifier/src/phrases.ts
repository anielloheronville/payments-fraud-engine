import { type AlertEvent, duration, type Language } from '@payments/shared/alerts';

/** O que o vigia escreve por conta própria, além dos textos que divide com a tela "Ao vivo". */
export interface NotifierPhrases {
  /** O texto do alerta de "API sem resposta", com o motivo de a leitura ter falhado. */
  unreachable(reason: string): string;
  /** Por que a leitura falhou. Entra no texto de `unreachable`. */
  reasons: {
    tokenRefused: string;
    timeout(seconds: number): string;
    unreadable: string;
    noConnection: string;
  };
  /** O começo do título do aviso, conforme o que mudou no problema. */
  worsened(title: string): string;
  reminder(title: string): string;
  resolved(title: string): string;
  /** O texto do lembrete de um problema crítico que continua aberto. */
  openFor(seconds: number, text: string): string;
  noneOpen: string;
  stillOpen(titles: string[]): string;
  /** O começo da linha de log de cada mudança. */
  events: Record<AlertEvent['kind'], string>;
  test: { title: string; text: string };
}

export const NOTIFIER_PHRASES: Record<Language, NotifierPhrases> = {
  pt: {
    unreachable: (reason) =>
      `O vigia não consegue ler a situação do banco (${reason}). Enquanto isso, ele não vê outros problemas.`,
    reasons: {
      tokenRefused: 'token recusado',
      timeout: (seconds) => `sem resposta em ${seconds} s`,
      unreadable: 'resposta ilegível',
      noConnection: 'sem conexão',
    },
    worsened: (title) => `Piorou: ${title}`,
    reminder: (title) => `Continua: ${title}`,
    resolved: (title) => `Resolvido: ${title}`,
    openFor: (seconds, text) => `Aberto há ${duration(seconds)}. ${text}`,
    noneOpen: 'Nenhum alerta aberto.',
    stillOpen: (titles) => `Continua aberto: ${titles.join(', ')}.`,
    events: { opened: 'Alerta aberto', worsened: 'Alerta piorou', resolved: 'Alerta resolvido' },
    test: {
      title: 'Teste do vigia de alertas',
      text: 'Se este aviso chegou com o celular bloqueado, os alertas do banco também vão chegar.',
    },
  },
  en: {
    unreachable: (reason) =>
      `The notifier cannot read the bank's status (${reason}). Until it can, it sees no other problem.`,
    reasons: {
      tokenRefused: 'token refused',
      timeout: (seconds) => `no response in ${seconds} s`,
      unreadable: 'unreadable response',
      noConnection: 'no connection',
    },
    worsened: (title) => `Worse: ${title}`,
    reminder: (title) => `Still open: ${title}`,
    resolved: (title) => `Resolved: ${title}`,
    openFor: (seconds, text) => `Open for ${duration(seconds, 'en')}. ${text}`,
    noneOpen: 'No open alerts.',
    stillOpen: (titles) => `Still open: ${titles.join(', ')}.`,
    events: { opened: 'Alert opened', worsened: 'Alert got worse', resolved: 'Alert resolved' },
    test: {
      title: 'Alert notifier test',
      text: 'If this notice arrived with the phone locked, the bank alerts will arrive too.',
    },
  },
};
