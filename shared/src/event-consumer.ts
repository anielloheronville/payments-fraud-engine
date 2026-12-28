import { setTimeout as sleep } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import type { KafkaJS } from '@confluentinc/kafka-javascript';
import type { PoolClient } from 'pg';
import { type Database, DatabaseUnavailableError } from './database.js';
import { type EventEnvelope, parseEnvelope, PermanentError, TOPICS } from './events.js';
import { createKafka, ManagedProducer } from './kafka.js';
import type { Shard } from './shards.js';

/** Esperas entre as novas tentativas de uma mensagem que falhou por um erro inesperado. */
const RETRY_DELAYS_MS = [500, 2_000, 5_000];
/** Espera antes de reler a mensagem quando o banco ou a DLQ estão fora do ar. */
const UNAVAILABLE_DELAY_MS = 5_000;
const SHUTDOWN_TIMEOUT_MS = 10_000;
/** Quantas mensagens cabem em uma transação do banco. */
const MAX_BATCH_SIZE = 500;
/**
 * De quanto em quanto tempo o Kafka fica sabendo o que já foi processado. O padrão é 5 s; com 1 s,
 * a fila medida de fora (o que o grupo ainda não confirmou) erra por no máximo um segundo de
 * movimento, e uma queda faz repetir menos mensagens.
 */
const COMMIT_INTERVAL_MS = 1_000;
/** Limite do processamento uma a uma, bem abaixo dos 5 minutos em que o Kafka expulsa o consumer. */
const ONE_BY_ONE_LIMIT_MS = 60_000;

export interface EventConsumerOptions {
  brokers: string;
  /** Define de qual divisão são o tópico, o grupo e a DLQ. */
  shard: Shard;
  groupId: string;
  topic: string;
  /**
   * Aplica a regra de negócio a um lote de eventos inéditos, na ordem recebida, usando o `client`
   * informado, para que tudo seja confirmado junto com o registro de eventos processados. Se um
   * dos eventos for inválido, basta lançar o erro. O retorno vai para o log depois do COMMIT.
   */
  handle: (client: PoolClient, events: EventEnvelope[]) => Promise<Record<string, unknown>>;
}

/** Uma mensagem, sua origem e como pausar a partição de onde veio. */
type Received = Pick<KafkaJS.EachMessagePayload, 'topic' | 'partition' | 'message' | 'pause'>;

/**
 * Consome um tópico aplicando cada evento exatamente uma vez no banco.
 *
 * O Kafka entrega cada mensagem pelo menos uma vez, então a mesma pode chegar repetida. O
 * registro em processed_events, na transação da regra de negócio, faz a repetição ser ignorada.
 *
 * As mensagens são processadas em lotes, cada um em uma única transação. Se um lote falha, nada
 * dele é gravado, e suas mensagens são processadas uma a uma para isolar a que tem problema:
 * - mensagem inválida (PermanentError): DLQ na hora, porque tentar de novo não resolve;
 * - erro inesperado: novas tentativas e, se persistir, DLQ, para não travar a partição;
 * - banco fora do ar: a partição pausa e a mensagem é relida depois. Não vai para a DLQ, porque
 *   o problema não é dela; do contrário, uma queda curta mandaria todos os eventos para lá.
 */
export class EventConsumer {
  private readonly logger = new Logger(EventConsumer.name);
  private readonly stopping = new AbortController();
  private readonly kafka: KafkaJS.Kafka;
  private readonly deadLetters: ManagedProducer;
  private consumer?: KafkaJS.Consumer;
  private starting?: Promise<void>;

  constructor(
    private readonly db: Database,
    private readonly options: EventConsumerOptions,
  ) {
    this.kafka = createKafka(options.groupId, options.brokers);
    this.deadLetters = new ManagedProducer(this.kafka, this.stopping.signal);
  }

  /** Começa a consumir em segundo plano, insistindo até o Kafka responder. */
  start(): void {
    this.starting = this.connect();
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    const finished = (async () => {
      await this.consumer?.disconnect().catch(() => {}); // espera a mensagem em andamento
      await this.starting;
      await this.deadLetters.close();
    })();
    await Promise.race([finished, sleep(SHUTDOWN_TIMEOUT_MS, undefined, { ref: false })]);
  }

  private async connect(): Promise<void> {
    const { shard } = this.options;
    const groupId = shard.scoped(this.options.groupId);
    const topic = shard.scoped(this.options.topic);
    while (!this.stopping.signal.aborted) {
      const consumer = this.kafka.consumer({
        kafkaJS: { groupId, fromBeginning: true, autoCommitInterval: COMMIT_INTERVAL_MS },
        'js.consumer.max.batch.size': MAX_BATCH_SIZE,
      });
      this.consumer = consumer;
      try {
        await consumer.connect();
        await consumer.subscribe({ topic });
        await consumer.run({
          partitionsConsumedConcurrently: 3,
          eachBatchAutoResolve: false, // o offset só avança com resolveOffset
          eachBatch: (batch) => this.onBatch(batch),
        });
        this.logger.log(`Consumindo ${topic} no grupo ${groupId}`);
        return;
      } catch (error) {
        if (this.stopping.signal.aborted) return;
        this.logger.error(`Falha ao conectar ao Kafka: ${(error as Error).message}`);
        await consumer.disconnect().catch(() => {});
        await this.wait(UNAVAILABLE_DELAY_MS);
      }
    }
  }

  private async onBatch(payload: KafkaJS.EachBatchPayload): Promise<void> {
    const { topic, partition, messages } = payload.batch;
    const pause = () => payload.pause();

    if (messages.length > 1) {
      try {
        await this.process(
          topic,
          messages.map((message) => parseEnvelope(message.value)),
        );
        payload.resolveOffset(messages.at(-1)!.offset);
        return;
      } catch (error) {
        if (this.stopping.signal.aborted) throw error;
        if (error instanceof DatabaseUnavailableError) {
          this.redeliverLater({ topic, partition, message: messages[0]!, pause }, error);
        }
        this.logger.warn(
          `Lote de ${messages.length} mensagens de ${topic}[${partition}] falhou e será processado uma a uma: ${(error as Error).message}`,
        );
      }
    }

    const deadline = Date.now() + ONE_BY_ONE_LIMIT_MS;
    for (const message of messages) {
      await this.onMessage({ topic, partition, message, pause });
      payload.resolveOffset(message.offset);
      // O que sobrar volta em um novo lote, a partir do último offset resolvido.
      if (this.stopping.signal.aborted || Date.now() > deadline) return;
    }
  }

  private async onMessage(received: Received): Promise<void> {
    const { topic, message } = received;
    for (let retries = 0; ; retries += 1) {
      try {
        await this.process(topic, [parseEnvelope(message.value)]);
        return;
      } catch (error) {
        if (this.stopping.signal.aborted) throw error; // será relida na próxima subida
        if (error instanceof DatabaseUnavailableError) this.redeliverLater(received, error);

        const delay = RETRY_DELAYS_MS[retries];
        if (error instanceof PermanentError || delay === undefined) {
          await this.sendToDeadLetter(received, error as Error, retries);
          return;
        }
        this.logger.warn(
          `${position(received)} falhou, nova tentativa em ${delay} ms: ${(error as Error).message}`,
        );
        await this.wait(delay);
      }
    }
  }

  /** Processa os eventos em uma única transação, pulando os que já foram processados antes. */
  private async process(topic: string, events: EventEnvelope[]): Promise<void> {
    const { groupId, handle } = this.options;
    const startedAt = performance.now();
    const result = await this.db.transaction(async (client) => {
      const { rows } = await client.query<{ event_id: string }>(
        `INSERT INTO processed_events (consumer_group, event_id, topic)
         SELECT $1, event_id, $2 FROM unnest($3::uuid[]) AS event_id
         ON CONFLICT DO NOTHING
         RETURNING event_id`,
        [groupId, topic, events.map((event) => event.event_id)],
      );
      // delete() só devolve true na primeira vez: descarta também repetições dentro do lote.
      const unseen = new Set(rows.map((row) => row.event_id));
      const fresh = events.filter((event) => unseen.delete(event.event_id.toLowerCase()));
      const outcome = fresh.length > 0 ? await handle(client, fresh) : {};
      return { events: events.length, repeated: events.length - fresh.length, ...outcome };
    });
    this.logger.log({
      ...result,
      durationMs: Math.round(performance.now() - startedAt),
      ...(events.length === 1 && { eventId: events[0]!.event_id, traceId: events[0]!.trace_id }),
    });
  }

  /** Pausa a partição e lança o erro: o cliente Kafka volta o offset e relê a mensagem depois. */
  private redeliverLater(received: Received, error: Error): never {
    this.logger.error(
      `${position(received)} será relida em ${UNAVAILABLE_DELAY_MS} ms: ${error.message}`,
    );
    const resume = received.pause();
    setTimeout(() => {
      try {
        resume();
      } catch {
        // A partição passou para outra instância, que vai reler a mensagem.
      }
    }, UNAVAILABLE_DELAY_MS).unref();
    throw error;
  }

  /**
   * Guarda a mensagem original, byte a byte, com o motivo nos cabeçalhos. Para reprocessar, basta
   * devolver o conteúdo ao x-original-topic com a chave x-original-key: como a transação do banco
   * foi desfeita, o evento não consta como processado.
   */
  private async sendToDeadLetter(received: Received, error: Error, retries: number): Promise<void> {
    const { topic, partition, message } = received;
    const originalKey = message.key?.toString() ?? '';
    try {
      await this.deadLetters.send([
        {
          topic: this.options.shard.scoped(TOPICS.deadLetter),
          messages: [
            {
              key: eventIdOf(message.value) ?? originalKey,
              value: message.value,
              headers: {
                ...message.headers,
                'x-original-topic': topic,
                'x-original-partition': String(partition),
                'x-original-offset': message.offset,
                'x-original-key': originalKey,
                'x-consumer-group': this.options.groupId,
                'x-error-message': error.message.slice(0, 500),
                'x-retry-count': String(retries),
                'x-failed-at': new Date().toISOString(),
              },
            },
          ],
        },
      ]);
    } catch (sendError) {
      this.redeliverLater(received, sendError as Error);
    }
    this.logger.error(`${position(received)} enviada para a DLQ: ${error.message}`);
  }

  private wait(ms: number): Promise<void> {
    return sleep(ms, undefined, { signal: this.stopping.signal }).catch(() => {});
  }
}

function position({ topic, partition, message }: Received): string {
  return `Mensagem ${topic}[${partition}]@${message.offset}`;
}

function eventIdOf(value: Buffer | null): string | undefined {
  try {
    return parseEnvelope(value).event_id;
  } catch {
    return undefined;
  }
}
