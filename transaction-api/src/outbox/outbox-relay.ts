import { setTimeout as sleep } from 'node:timers/promises';
import {
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createKafka,
  Database,
  type EventEnvelope,
  ManagedProducer,
  Shard,
} from '@payments/shared';
import type { Env } from '../config.js';

const BATCH_SIZE = 1_000;
const MAX_BACKOFF_MS = 30_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;

/** Identifica, no PostgreSQL, a trava que permite um único relay ativo por vez. */
const RELAY_LOCK_ID = 7_201_001;

interface OutboxRow {
  seq: string; // o driver devolve BIGINT como texto
  event_id: string;
  topic: string;
  destination_shard: number | null;
  message_key: string;
  event_type: string;
  event_version: string;
  trace_id: string | null;
  payload: Record<string, unknown>;
  created_at: Date;
}

/**
 * Envia ao Kafka os eventos gravados no outbox, na ordem em que foram criados.
 *
 * A entrega é "pelo menos uma vez": se o processo cair depois do envio e antes do COMMIT, o
 * evento sai de novo com o mesmo event_id, e os consumers o descartam via processed_events.
 *
 * Kafka fora do ar não afeta a API: os eventos se acumulam no banco e saem quando ele voltar.
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(OutboxRelay.name);
  private readonly stop = new AbortController();
  private readonly producer: ManagedProducer;
  private loop?: Promise<void>;

  constructor(
    private readonly db: Database,
    private readonly shard: Shard,
    private readonly config: ConfigService<Env, true>,
  ) {
    const kafka = createKafka('outbox-relay', config.get('KAFKA_BROKERS', { infer: true }));
    this.producer = new ManagedProducer(kafka, this.stop.signal);
  }

  onApplicationBootstrap(): void {
    if (this.config.get('OUTBOX_RELAY_ENABLED', { infer: true })) this.loop = this.run();
  }

  async beforeApplicationShutdown(): Promise<void> {
    if (!this.loop) return;
    this.stop.abort();
    // Dá tempo ao lote em andamento. Se o Kafka não responder, o encerramento segue: o que não
    // foi confirmado continua pendente no banco.
    const finished = this.loop.then(() => this.producer.close());
    await Promise.race([finished, sleep(SHUTDOWN_TIMEOUT_MS, undefined, { ref: false })]);
  }

  private async run(): Promise<void> {
    const interval = this.config.get('OUTBOX_POLL_INTERVAL_MS', { infer: true });
    let failures = 0;

    while (!this.stop.signal.aborted) {
      let delay = interval;
      try {
        const published = await this.publishBatch();
        failures = 0;
        if (published === BATCH_SIZE) delay = 0; // ainda há fila: segue sem esperar
      } catch (error) {
        if (this.stop.signal.aborted) return;
        failures += 1;
        delay = Math.min(interval * 2 ** failures, MAX_BACKOFF_MS);
        this.logger.error(
          `Falha ao publicar o outbox (tentativa ${failures}, nova em ${delay} ms): ${(error as Error).message}`,
        );
      }
      await sleep(delay, undefined, { signal: this.stop.signal }).catch(() => {});
    }
  }

  /** Publica um lote e devolve quantos eventos saíram. */
  private async publishBatch(): Promise<number> {
    // Conecta antes de abrir a transação, para não segurar a trava enquanto espera o Kafka.
    await this.producer.connect();

    return this.db.transaction(async (client) => {
      // Com várias instâncias da API no ar, só uma publica por vez; é isso que mantém a ordem.
      // A trava se desfaz sozinha no fim da transação, mesmo se o processo cair.
      const lock = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock($1) AS acquired',
        [RELAY_LOCK_ID],
      );
      if (!lock.rows[0]!.acquired) return 0;

      const { rows } = await client.query<OutboxRow>(
        `SELECT seq, event_id, topic, destination_shard, message_key, event_type, event_version, trace_id, payload, created_at
           FROM outbox_events
          WHERE published_at IS NULL
          ORDER BY seq
          LIMIT $1`,
        [BATCH_SIZE],
      );
      if (rows.length === 0) return 0;

      await this.producer.send(groupByTopic(rows, this.shard));
      await client.query(
        'UPDATE outbox_events SET published_at = clock_timestamp() WHERE seq = ANY($1::bigint[])',
        [rows.map((row) => row.seq)],
      );
      return rows.length;
    });
  }
}

function groupByTopic(rows: OutboxRow[], shard: Shard) {
  const byTopic = new Map<string, { key: string; value: string }[]>();
  for (const row of rows) {
    const topic = shard.scoped(row.topic, row.destination_shard ?? undefined);
    const messages = byTopic.get(topic) ?? [];
    messages.push({ key: row.message_key, value: JSON.stringify(toEnvelope(row)) });
    byTopic.set(topic, messages);
  }
  return [...byTopic].map(([topic, messages]) => ({ topic, messages }));
}

function toEnvelope(row: OutboxRow): EventEnvelope {
  return {
    event_id: row.event_id,
    event_type: row.event_type,
    event_version: row.event_version,
    trace_id: row.trace_id,
    occurred_at: row.created_at.toISOString(),
    payload: row.payload,
  };
}
