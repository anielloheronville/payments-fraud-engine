import { Logger } from '@nestjs/common';
import kafkaClient, { type KafkaJS } from '@confluentinc/kafka-javascript';

const { CompressionTypes, IsolationLevel, Kafka, logLevel } = kafkaClient.KafkaJS;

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

/** Cada consulta ao Kafka desiste depois deste tempo. */
const QUERY_TIMEOUT_MS = 1_000;

/** Cliente que conecta no primeiro uso e é refeito depois de uma falha de conexão. */
class LazyClient<Client extends { connect(): Promise<unknown>; disconnect(): Promise<unknown> }> {
  private connection?: { client: Client; ready: Promise<unknown> };

  constructor(private readonly create: () => Client) {}

  async get(): Promise<Client> {
    this.connection ??= this.open();
    const connection = this.connection;
    try {
      await connection.ready;
      return connection.client;
    } catch (error) {
      if (this.connection === connection) this.connection = undefined;
      throw error;
    }
  }

  async close(): Promise<void> {
    const connection = this.connection;
    this.connection = undefined;
    await connection?.client.disconnect().catch(() => {});
  }

  private open() {
    const client = this.create();
    return { client, ready: client.connect() };
  }
}

/**
 * Mede as filas no Kafka sem consumir nada. Conecta no primeiro uso.
 *
 * O que um grupo já confirmou é lido por um consumidor do próprio grupo que nunca assina um tópico
 * e, por isso, não entra na divisão das partições. A consulta equivalente pelo cliente de
 * administração (fetchOffsets) derruba o processo, com falha de segmentação, enquanto o
 * coordenador do grupo não está disponível, como em um Kafka recém-criado.
 *
 * Faça uma chamada de cada vez. Cada uma ocupa uma das quatro threads de apoio do Node até o Kafka
 * responder; várias juntas, com ele fora do ar, atrasariam o resto do processo.
 */
export class QueueMeter {
  private readonly admin: LazyClient<KafkaJS.Admin>;
  private readonly members = new Map<string, LazyClient<KafkaJS.Consumer>>();

  constructor(private readonly kafka: KafkaJS.Kafka) {
    this.admin = new LazyClient(() => kafka.admin());
  }

  /** Mensagens guardadas no tópico. */
  async stored(topic: string): Promise<number> {
    const partitions = await this.offsets(topic);
    return partitions.reduce((sum, { high, low }) => sum + Number(high) - Number(low), 0);
  }

  /**
   * Mensagens do tópico que o grupo ainda não confirmou. O consumidor confirma de tempos em
   * tempos, e não a cada mensagem: entre uma confirmação e outra, o número cresce sem que haja
   * mais fila.
   */
  async waiting(groupId: string, topic: string): Promise<number> {
    // Primeiro a consulta que desiste rápido: com o Kafka fora do ar, a conexão do consumidor
    // insiste por mais de um minuto.
    const partitions = await this.offsets(topic);
    const member = await this.member(groupId).get();
    const confirmed = await member.committed(
      partitions.map(({ partition }) => ({ topic, partition })),
      QUERY_TIMEOUT_MS,
    );
    const offsets = new Map(confirmed.map(({ partition, offset }) => [partition, Number(offset)]));
    return partitions.reduce((sum, { partition, high, low }) => {
      const offset = offsets.get(partition);
      // Sem nada confirmado na partição, o grupo começa do início dela.
      const next = offset !== undefined && offset >= 0 ? offset : Number(low);
      return sum + Math.max(0, Number(high) - next);
    }, 0);
  }

  async close(): Promise<void> {
    await Promise.all([this.admin, ...this.members.values()].map((client) => client.close()));
  }

  private async offsets(topic: string) {
    const admin = await this.admin.get();
    return admin.fetchTopicOffsets(topic, {
      timeout: QUERY_TIMEOUT_MS,
      isolationLevel: IsolationLevel.READ_UNCOMMITTED,
    });
  }

  private member(groupId: string): LazyClient<KafkaJS.Consumer> {
    let member = this.members.get(groupId);
    if (!member) {
      member = new LazyClient(() =>
        this.kafka.consumer({ kafkaJS: { groupId, autoCommit: false } }),
      );
      this.members.set(groupId, member);
    }
    return member;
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
