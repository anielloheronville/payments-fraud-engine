import { ALERT_PHRASES } from './alert-phrases.js';
import type { Language } from './language.js';
import type { Alert } from './live-status.js';

/**
 * Leituras seguidas com o problema para avisar, e sem ele para dar como resolvido. Um indicador
 * que oscila em torno do limite não vira uma sequência de avisos.
 */
const CONFIRM = 2;
const CLEAR = 5;
const KEPT = 30;

export interface AlertEvent {
  at: number;
  kind: 'opened' | 'worsened' | 'resolved';
  key: Alert['key'];
  title: string;
  level: Alert['level'];
  /** O texto do aviso; no resolvido, quanto tempo o problema durou. */
  text: string;
}

export interface Tracked {
  title: string;
  level: Alert['level'];
  since: number;
  lastSeen: number;
  seen: number;
  missing: number;
  announced: boolean;
}

export interface AlertLog {
  /** A leitura já contada: a mesma não confirma nada de novo. */
  reading: string;
  tracked: Partial<Record<Alert['key'], Tracked>>;
  /** Do mais novo para o mais antigo. */
  events: AlertEvent[];
}

export const EMPTY_LOG: AlertLog = { reading: '', tracked: {}, events: [] };

/**
 * Acompanha os problemas de uma leitura para a outra e diz o que mudou: o que começou, o que
 * piorou e o que acabou. Devolve o mesmo registro quando a leitura é repetida.
 */
export function track(
  log: AlertLog,
  alerts: Alert[],
  reading: string,
  now: number,
  language: Language = 'pt',
): { log: AlertLog; fresh: AlertEvent[] } {
  if (reading === log.reading) return { log, fresh: [] };

  const fresh: AlertEvent[] = [];
  const tracked: AlertLog['tracked'] = {};
  for (const { key, title, level, text } of alerts) {
    const before = log.tracked[key];
    const seen = (before?.seen ?? 0) + 1;
    const announced = before?.announced ?? false;
    if (!announced && seen >= CONFIRM) {
      fresh.push({ at: now, kind: 'opened', key, title, level, text });
    } else if (announced && before?.level === 'serious' && level === 'critical') {
      fresh.push({ at: now, kind: 'worsened', key, title, level, text });
    }
    tracked[key] = {
      title,
      level,
      since: before?.since ?? now,
      lastSeen: now,
      seen,
      missing: 0,
      announced: announced || seen >= CONFIRM,
    };
  }

  for (const [key, before] of Object.entries(log.tracked) as [Alert['key'], Tracked][]) {
    // Sumiu antes de se confirmar: era uma oscilação, e ninguém foi avisado.
    if (tracked[key] || !before.announced) continue;
    if (before.missing + 1 < CLEAR) {
      tracked[key] = { ...before, missing: before.missing + 1 };
      continue;
    }
    fresh.push({
      at: now,
      kind: 'resolved',
      key,
      title: before.title,
      level: before.level,
      text: ALERT_PHRASES[language].lasted((before.lastSeen - before.since) / 1_000),
    });
  }

  return {
    log: { reading, tracked, events: [...fresh.toReversed(), ...log.events].slice(0, KEPT) },
    fresh,
  };
}
