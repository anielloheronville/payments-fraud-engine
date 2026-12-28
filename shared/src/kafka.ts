import { Logger } from '@nestjs/common';
import kafkaClient, { type KafkaJS } from '@confluentinc/kafka-javascript';

const { CompressionTypes, Kafka, logLevel } = kafkaClient.KafkaJS;

export function createKafka(clientId: string, brokers: string): KafkaJS.Kafka {
  return new Kafka({
    kafkaJS: {
      clientId,
      brokers: brokers.split(','),
      connectionTimeout: 3_000,
      logLevel: logLevel.WARN,
      logger: nestLogger(new Logger('Kafka')),
    },
  });
}

/** Producer que conecta no primeiro uso e é refeito depois de uma falha de envio. */
export class ManagedProducer {
  private connection?: { producer: KafkaJS.Producer; ready: Promise<void> };

  /** `stop` interrompe uma conexão em andamento, que insiste por mais de um minuto. */
  constructor(
    private readonly kafka: KafkaJS.Kafka,
    private readonly stop: AbortSignal,
  ) {}

  async connect(): Promise<KafkaJS.Producer> {
    this.connection ??= this.open();
    const connection = this.connection;
    const interrupt = () => void connection.producer.disconnect().catch(() => {});
    this.stop.addEventListener('abort', interrupt, { once: true });
    try {
      await connection.ready;
      return connection.producer;
    } catch (error) {
      if (this.connection === connection) this.connection = undefined;
      throw error;
    } finally {
      this.stop.removeEventListener('abort', interrupt);
    }
  }

  /** Só retorna depois que o broker confirma todas as mensagens. */
  async send(topicMessages: KafkaJS.TopicMessages[]): Promise<void> {
    const producer = await this.connect();
    try {
      await producer.sendBatch({ topicMessages });
    } catch (error) {
      await this.close(); // um erro fatal deixaria este producer inutilizável para sempre
      throw error;
    }
  }

  async close(): Promise<void> {
    const connection = this.connection;
    this.connection = undefined;
    await connection?.producer.disconnect().catch(() => {});
  }

  private open() {
    const producer = this.kafka.producer({
      // Impede que as retentativas internas do cliente dupliquem ou reordenem mensagens.
      kafkaJS: { idempotent: true, acks: -1, compression: CompressionTypes.LZ4 },
      // O padrão de 5 minutos prenderia quem espera a confirmação por tempo demais.
      'message.timeout.ms': 10_000,
    });
    return { producer, ready: producer.connect() };
  }
}

/**
 * Leva os logs do cliente Kafka para o mesmo formato dos demais. Os "erros" da biblioteca são
 * quedas de conexão que ela mesma tenta resolver, repetidas a cada poucos segundos; por isso vão
 * como debug. As falhas que importam chegam como exceção a quem usa o cliente.
 */
function nestLogger(logger: Logger): KafkaJS.Logger {
  const adapter: KafkaJS.Logger = {
    error: (message) => logger.debug(message),
    warn: (message) => logger.warn(message),
    info: () => {},
    debug: () => {},
    namespace: () => adapter,
    setLogLevel: () => {},
  };
  return adapter;
}
