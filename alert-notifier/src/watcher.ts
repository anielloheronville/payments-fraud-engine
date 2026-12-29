import { setTimeout as sleep } from 'node:timers/promises';
import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Language, LiveSnapshot } from '@payments/shared/alerts';
import { type Channel, channelFor, deliver } from './channels.js';
import type { Env } from './config.js';
import { NOTIFIER_PHRASES, type NotifierPhrases } from './phrases.js';
import { type Notice, type Reading, START, watch, type WatchPolicy } from './watch.js';

const READ_TIMEOUT_MS = 5_000;

/**
 * Lê a situação do banco de tempos em tempos, como a tela "Ao vivo" faz, e manda os avisos pelo
 * canal configurado. Roda fora da API de propósito: se a API cair, é ele quem avisa.
 */
@Injectable()
export class Watcher implements OnApplicationShutdown {
  private readonly logger = new Logger(Watcher.name);
  private readonly url: string;
  private readonly token: string;
  private readonly intervalMs: number;
  private readonly policy: WatchPolicy;
  private readonly language: Language;
  private readonly phrases: NotifierPhrases;
  private readonly channel: Channel | null;
  private readonly stopping = new AbortController();
  private state = START;
  private running: Promise<void> = Promise.resolve();
  private sending: Promise<void> = Promise.resolve();

  constructor(config: ConfigService<Env, true>) {
    const env = <Name extends keyof Env>(name: Name): Env[Name] =>
      config.get(name, { infer: true });
    this.url = env('LIVE_URL');
    this.token = env('LIVE_TOKEN');
    this.intervalMs = env('POLL_INTERVAL_MS');
    this.policy = {
      minGapMs: env('ALERT_MIN_GAP_SECONDS') * 1_000,
      remindAfterMs: env('ALERT_REMINDER_SECONDS') * 1_000,
    };
    this.language = env('ALERT_LANGUAGE');
    this.phrases = NOTIFIER_PHRASES[this.language];
    this.channel = channelFor({
      ALERT_CHANNEL: env('ALERT_CHANNEL'),
      NTFY_URL: env('NTFY_URL'),
      NTFY_TOPIC: env('NTFY_TOPIC'),
      NTFY_TOKEN: env('NTFY_TOKEN'),
      WEBHOOK_URL: env('WEBHOOK_URL'),
      PANEL_URL: env('PANEL_URL'),
    });
  }

  start(): void {
    const where = this.channel ? `pelo canal ${this.channel.name}` : 'só neste log';
    this.logger.log(`Vigiando ${this.url} a cada ${this.intervalMs} ms. Avisos ${where}.`);
    this.running = this.run();
  }

  private async run(): Promise<void> {
    const { signal } = this.stopping;
    while (!signal.aborted) {
      await this.tick();
      await sleep(this.intervalMs, undefined, { signal }).catch(() => undefined);
    }
  }

  /** Uma leitura: acompanha os problemas e manda o aviso, se houver. */
  async tick(now = Date.now()): Promise<void> {
    const reading = await this.read();
    const { state, fresh, notice } = watch(this.state, reading, now, this.policy, this.language);
    this.state = state;
    for (const { kind, title, text } of fresh) {
      const line = `${this.phrases.events[kind]}: ${title}. ${text}`;
      if (kind === 'resolved') this.logger.log(line);
      else this.logger.warn(line);
    }
    if (notice) this.send(notice);
  }

  private async read(): Promise<Reading> {
    const { reasons } = this.phrases;
    try {
      const response = await fetch(this.url, {
        headers: { Authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      if (response.ok) return { snapshot: (await response.json()) as LiveSnapshot };
      await response.body?.cancel();
      return {
        failure: response.status === 401 ? reasons.tokenRefused : `HTTP ${response.status}`,
      };
    } catch (error) {
      const { name } = error as Error;
      if (name === 'TimeoutError') return { failure: reasons.timeout(READ_TIMEOUT_MS / 1_000) };
      return { failure: name === 'SyntaxError' ? reasons.unreadable : reasons.noConnection };
    }
  }

  /** Um aviso de cada vez e na ordem. A leitura seguinte não espera o envio. */
  private send(notice: Notice): void {
    const { channel } = this;
    if (!channel) return;
    this.sending = this.sending
      .then(() => deliver(channel, notice))
      .then(
        () => this.logger.log(`Aviso enviado pelo canal ${channel.name}: ${notice.title}`),
        (error: Error) => this.logger.error(`Aviso perdido: ${notice.title}. ${error.message}`),
      );
  }

  /** Os avisos que já saíram terminam de ser entregues, ou de falhar. */
  delivered(): Promise<void> {
    return this.sending;
  }

  /** Manda um aviso de teste, para conferir que o celular recebe. */
  async sendTest(): Promise<void> {
    if (!this.channel) {
      throw new Error('Nenhum canal de avisos configurado: defina ALERT_CHANNEL no .env');
    }
    const notice: Notice = {
      at: Date.now(),
      urgency: 'serious',
      ...this.phrases.test,
      items: [],
      open: [],
    };
    await deliver(this.channel, notice, { attempts: 1 });
    this.logger.log(`Aviso de teste enviado pelo canal ${this.channel.name}.`);
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping.abort();
    await this.running;
    await this.sending;
  }
}
