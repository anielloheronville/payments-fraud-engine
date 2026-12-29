import {
  type Alert,
  type AlertEvent,
  type AlertLog,
  ALERT_PHRASES,
  assess,
  EMPTY_LOG,
  type Language,
  type LiveSnapshot,
  track,
} from '@payments/shared/alerts';
import { NOTIFIER_PHRASES, type NotifierPhrases } from './phrases.js';

/** O que o vigia leu: os números da tela "Ao vivo" ou o motivo de não ter conseguido. */
export type Reading = { snapshot: LiveSnapshot } | { failure: string };

/** Uma mudança em um problema. O lembrete é de um problema crítico que continua aberto. */
export interface NoticeItem {
  kind: AlertEvent['kind'] | 'reminder';
  key: Alert['key'];
  title: string;
  level: Alert['level'];
  text: string;
}

/** Um aviso para o celular, com tudo o que mudou desde o aviso anterior. */
export interface Notice {
  at: number;
  /** O crítico chama quem está de plantão; o resolvido só fica na lista de notificações. */
  urgency: 'critical' | 'serious' | 'resolved';
  title: string;
  text: string;
  items: NoticeItem[];
  /** Os problemas que continuam abertos depois deste aviso. */
  open: string[];
}

export interface WatchState {
  log: AlertLog;
  /** Os problemas da última leitura que deu certo. */
  known: Alert[];
  /** O que mudou e ainda não foi avisado, uma linha por problema. */
  pending: NoticeItem[];
  /** Quando cada problema aberto foi avisado pela última vez. */
  told: Partial<Record<Alert['key'], number>>;
  /** O último aviso que saiu. */
  last: { at: number; urgency: Notice['urgency'] } | null;
}

export interface WatchPolicy {
  /**
   * Intervalo mínimo entre dois avisos: o que mudar nesse tempo chega junto. Um problema crítico
   * só espera se o aviso anterior já era urgente, para não ficar atrás de um aviso menor.
   */
  minGapMs: number;
  /** De quanto em quanto tempo um problema crítico aberto é lembrado. Zero desliga. */
  remindAfterMs: number;
}

export const START: WatchState = { log: EMPTY_LOG, known: [], pending: [], told: {}, last: null };

/**
 * Sem leitura, o vigia está cego: isso já é um problema, e dos mais graves. Os que ele conhecia
 * continuam valendo, porque ninguém viu que acabaram.
 */
const unreachable = (reason: string, language: Language): Alert => ({
  key: 'api',
  title: ALERT_PHRASES[language].titles.api,
  level: 'critical',
  text: NOTIFIER_PHRASES[language].unreachable(reason),
});

/**
 * Um passo do vigia: recebe uma leitura, acompanha os problemas com as mesmas regras da tela
 * "Ao vivo" e decide se há o que avisar agora. Os avisos saem no idioma pedido.
 */
export function watch(
  state: WatchState,
  reading: Reading,
  now: number,
  policy: WatchPolicy,
  language: Language = 'pt',
): { state: WatchState; fresh: AlertEvent[]; notice: Notice | null } {
  const phrases = NOTIFIER_PHRASES[language];
  const failed = 'failure' in reading;
  const known = failed ? state.known : assess(reading.snapshot, language).alerts;
  const alerts = failed ? [unreachable(reading.failure, language), ...known] : known;
  const { log, fresh } = track(
    state.log,
    alerts,
    failed ? `falha-${now}` : reading.snapshot.at,
    now,
    language,
  );

  let pending = fresh.reduce(merge, state.pending);
  for (const alert of alerts) {
    const tracked = log.tracked[alert.key];
    if (policy.remindAfterMs === 0 || alert.level !== 'critical' || !tracked?.announced) continue;
    if (pending.some(({ key }) => key === alert.key)) continue;
    if (now - (state.told[alert.key] ?? tracked.since) < policy.remindAfterMs) continue;
    pending = [
      ...pending,
      {
        kind: 'reminder',
        key: alert.key,
        title: alert.title,
        level: alert.level,
        text: phrases.openFor((now - tracked.since) / 1_000, alert.text),
      },
    ];
  }

  const { last } = state;
  const tooSoon = last !== null && now - last.at < policy.minGapMs;
  const escalates = last?.urgency !== 'critical' && pending.some((item) => rank(item) === 0);
  if (pending.length === 0 || (tooSoon && !escalates)) {
    return { state: { ...state, log, known, pending }, fresh, notice: null };
  }
  const told = { ...state.told };
  for (const { kind, key } of pending) {
    if (kind === 'resolved') delete told[key];
    else told[key] = now;
  }
  const notice = compose(pending, log, now, phrases);
  return {
    state: { log, known, pending: [], told, last: { at: now, urgency: notice.urgency } },
    fresh,
    notice,
  };
}

/** Guarda só a última mudança de cada problema. */
function merge(pending: NoticeItem[], { kind, key, title, level, text }: AlertEvent): NoticeItem[] {
  const before = pending.find((item) => item.key === key);
  // Abriu e piorou antes de qualquer aviso: para quem lê, abriu já no nível mais grave.
  const opened = before?.kind === 'opened' && kind === 'worsened';
  return [
    ...pending.filter((item) => item.key !== key),
    { kind: opened ? 'opened' : kind, key, title, level, text },
  ];
}

/** O mais grave vem primeiro e dá o título do aviso. */
const rank = ({ kind, level }: NoticeItem) =>
  kind === 'resolved' ? 2 : level === 'critical' ? 0 : 1;
const URGENCIES = ['critical', 'serious', 'resolved'] as const;

function compose(
  pending: NoticeItem[],
  log: AlertLog,
  now: number,
  phrases: NotifierPhrases,
): Notice {
  const label = ({ kind, title }: NoticeItem) => (kind === 'opened' ? title : phrases[kind](title));
  const items = pending.toSorted((a, b) => rank(a) - rank(b));
  const first = items[0]!;
  const open = Object.values(log.tracked)
    .filter(({ announced }) => announced)
    .map(({ title }) => title);

  const lines =
    items.length === 1 ? [first.text] : items.map((item) => `${label(item)}. ${item.text}`);
  // Quem lê que algo acabou quer saber se acabou tudo.
  if (items.some(({ kind }) => kind === 'resolved')) {
    lines.push(open.length === 0 ? phrases.noneOpen : phrases.stillOpen(open));
  }
  return {
    at: now,
    urgency: URGENCIES[rank(first)],
    title: items.length === 1 ? label(first) : `${label(first)} (+${items.length - 1})`,
    text: lines.join('\n'),
    items,
    open,
  };
}
