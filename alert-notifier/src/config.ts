import { type Language, LANGUAGES, LIVE_SCREEN } from '@payments/shared/alerts';
import { EnvReader } from '@payments/shared/env';

export interface Env {
  LIVE_URL: string;
  LIVE_TOKEN: string;
  POLL_INTERVAL_MS: number;
  ALERT_CHANNEL: 'none' | 'ntfy' | 'webhook';
  /** O idioma dos avisos que chegam ao celular. */
  ALERT_LANGUAGE: Language;
  NTFY_URL: string;
  NTFY_TOPIC: string;
  NTFY_TOKEN: string;
  WEBHOOK_URL: string;
  /**
   * Endereço da tela "Ao vivo", aberto ao tocar na notificação. Vazio quando não há. Na
   * configuração vai só o endereço do painel: a tela é completada aqui.
   */
  PANEL_URL: string;
  ALERT_MIN_GAP_SECONDS: number;
  ALERT_REMINDER_SECONDS: number;
}

/**
 * O link do aviso abre a tela "Ao vivo", e não a revisão, que é a tela inicial do painel. O final
 * do endereço é completado aqui porque não dá para confiar nele vindo do arquivo .env: lá, o que
 * vem depois de um # sem aspas é comentário, e o endereço chegaria cortado.
 */
function liveScreen(panel: string): string {
  if (!URL.canParse(panel)) return panel;
  const url = new URL(panel);
  if (url.hash === '') url.hash = LIVE_SCREEN;
  return url.href;
}

export function validateEnv(raw: Record<string, unknown>): Env {
  const reader = new EnvReader(raw);
  const channel = reader.choice('ALERT_CHANNEL', ['none', 'ntfy', 'webhook'] as const, 'none');
  const env: Env = {
    LIVE_URL: reader.url('LIVE_URL', { fallback: 'http://127.0.0.1:3000/v1/live' }),
    LIVE_TOKEN: reader.text('LIVE_TOKEN', { minLength: 24 }),
    POLL_INTERVAL_MS: reader.integer('POLL_INTERVAL_MS', {
      fallback: 2_000,
      min: 500,
      max: 60_000,
    }),
    ALERT_CHANNEL: channel,
    ALERT_LANGUAGE: reader.choice('ALERT_LANGUAGE', LANGUAGES, 'pt'),
    NTFY_URL: reader.url('NTFY_URL', { fallback: 'https://ntfy.sh' }),
    // O tópico faz o papel de senha: um nome curto seria fácil de adivinhar.
    NTFY_TOPIC:
      channel === 'ntfy'
        ? reader.text('NTFY_TOPIC', { minLength: 16, pattern: /^[A-Za-z0-9_-]{1,64}$/ })
        : '',
    NTFY_TOKEN: reader.optional('NTFY_TOKEN') ?? '',
    WEBHOOK_URL: channel === 'webhook' ? reader.url('WEBHOOK_URL') : '',
    PANEL_URL:
      reader.optional('PANEL_URL') === undefined ? '' : liveScreen(reader.url('PANEL_URL')),
    ALERT_MIN_GAP_SECONDS: reader.integer('ALERT_MIN_GAP_SECONDS', {
      fallback: 15,
      min: 0,
      max: 3_600,
    }),
    ALERT_REMINDER_SECONDS: reader.integer('ALERT_REMINDER_SECONDS', {
      fallback: 300,
      min: 0,
      max: 86_400,
    }),
  };
  reader.assertValid();
  return env;
}
