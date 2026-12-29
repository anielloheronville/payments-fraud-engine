import { setTimeout as sleep } from 'node:timers/promises';
import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CONSUMER_GROUPS,
  createKafka,
  type KafkaQueues,
  QueueMeter,
  Shard,
  TOPICS,
} from '@payments/shared';
import type { Env } from '../config.js';

const TIMEOUT_MS = 1_500;
/** Depois de uma falha, espera antes de perguntar de novo a um Kafka que não responde. */
const REST_AFTER_FAILURE_MS = 5_000;

/**
 * Quantos eventos esperam por cada serviço desta divisão. O Kafka só sabe o que cada serviço já
 * confirmou, e a confirmação sai uma vez por segundo: o número inclui o que foi processado desde a
 * última, e por isso nunca é menor que a fila de verdade.
 */
@Injectable()
export class KafkaQueueReader implements OnApplicationShutdown {
  private readonly meter: QueueMeter;
  private reading?: Promise<KafkaQueues>;
  private restUntil = 0;

  constructor(
    private readonly shard: Shard,
    config: ConfigService<Env, true>,
  ) {
    const brokers = config.get('KAFKA_BROKERS', { infer: true });
    this.meter = new QueueMeter(createKafka('live-monitor', brokers));
  }

  /**
   * Nulo se o Kafka não responder a tempo. A consulta atrasada segue em segundo plano, para que
   * várias não se acumulem enquanto ele estiver fora do ar.
   */
  async read(): Promise<KafkaQueues | null> {
    if (!this.reading && performance.now() < this.restUntil) return null;
    this.reading ??= this.measure()
      .catch((error: unknown) => {
        this.restUntil = performance.now() + REST_AFTER_FAILURE_MS;
        throw error;
      })
      .finally(() => (this.reading = undefined));
    const answer = this.reading.catch(() => null);
    const timeout = new AbortController();
    try {
      const late = sleep(TIMEOUT_MS, null, { signal: timeout.signal }).catch(() => null);
      return await Promise.race([answer, late]);
    } finally {
      timeout.abort();
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.race([this.meter.close(), sleep(TIMEOUT_MS, undefined, { ref: false })]);
  }

  /** Uma consulta de cada vez: veja QueueMeter. */
  private async measure(): Promise<KafkaQueues> {
    const scoped = (name: string) => this.shard.scoped(name);
    const waiting = (group: keyof typeof CONSUMER_GROUPS, topic: string) =>
      this.meter.waiting(scoped(CONSUMER_GROUPS[group]), scoped(topic));
    const fraud = await waiting('fraud', TOPICS.created);
    const ledger = await waiting('ledger', TOPICS.approved);
    const transfers = this.shard.count > 1 ? await waiting('transfers', TOPICS.transfers) : 0;
    const deadLetters = await this.meter.stored(scoped(TOPICS.deadLetter));
    return { fraud, ledger, transfers, deadLetters };
  }
}
