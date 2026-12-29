// Ambientes Docker com os serviços compilados, como em produção: o das simulações e o do banco
// dividido para uso local. O banco de desenvolvimento não é tocado.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createWriteStream, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import kafkaClient from '@confluentinc/kafka-javascript';
import { Shard } from '@payments/shared';
import pg from 'pg';

export const MAX_SHARDS = 4;
const START_TIMEOUT_MS = 60_000;
const STALL_TIMEOUT_MS = 120_000;

export interface EnvironmentOptions {
  /** Nome do projeto no Docker. O PostgreSQL das divisões 2 em diante fica em projeto-2, etc. */
  project: string;
  /** Os bancos e as APIs das divisões usam portas seguidas, a partir destas. */
  ports: { postgres: number; kafka: number; kafkaUi: number; api: number };
  /** Em quantas partes o banco é dividido. */
  shards: number;
  /** Processadores do PostgreSQL de cada divisão. A memória acompanha: 640 MB para cada um. */
  databaseCpus: number;
}

/** SIMULATION_SLOT=2 usa um ambiente à parte, sem apagar o da última simulação. */
const SLOT = Number(process.env.SIMULATION_SLOT ?? 1);
const slotted = (port: number) => port + 10 * (SLOT - 1);
const SIMULATION = {
  project: SLOT === 1 ? 'payments-sim' : `payments-sim-slot${SLOT}`,
  ports: {
    postgres: slotted(5434),
    kafka: slotted(9192),
    kafkaUi: slotted(8082),
    api: slotted(3100),
  },
};
/** Porta do painel de cada ambiente. O do `npm run dev` atende na 5173. */
export const PANEL_PORTS = { shards: 5174, devOnWifi: 5175, simulation: slotted(5176) };
/** O que as simulações usam do computador, somando todas as divisões. */
const SIMULATION_CPUS = 4;

/** Lê --shards e --database-cpus, que valem para qualquer simulação. */
export function simulationOptions(args: {
  shards: string;
  'database-cpus'?: string;
}): EnvironmentOptions {
  const shards = Number(args.shards);
  if (!Number.isInteger(shards) || shards < 1 || shards > MAX_SHARDS) {
    throw new Error(`--shards deve ser um inteiro de 1 a ${MAX_SHARDS}`);
  }
  const databaseCpus = Number(args['database-cpus'] ?? SIMULATION_CPUS / shards);
  if (!(databaseCpus >= 0.5)) throw new Error('--database-cpus deve ser 0.5 ou mais');
  return { ...SIMULATION, shards, databaseCpus };
}

/** Quantos eventos já passaram por cada etapa. */
export interface Progress {
  created: number;
  approved: number;
  decided: number;
  settled: number;
  /** Avisos de dinheiro entre divisões, de ida e de volta. */
  transfers: number;
  deadLetters: number;
}

export interface ShardConnection {
  shard: Shard;
  /** Conexão com as permissões da aplicação, para gerar as operações. */
  loader: pg.Client;
  /** Conexão de administrador, para preparar as contas e conferir o resultado. */
  admin: pg.Client;
}

export interface Environment {
  /** A API ou, com o banco dividido, o gateway. */
  apiUrl: string;
  shards: ShardConnection[];
  /**
   * Lê o andamento de cada divisão e falha se um serviço cair, uma mensagem for para a DLQ ou tudo
   * parar.
   */
  progress: () => Promise<Progress[]>;
  /** Termina se um dos serviços cair. */
  serviceStopped: Promise<unknown>;
  stopServices: () => void;
  close: () => Promise<void>;
}

const pathTo = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

function compose(options: EnvironmentOptions, shard: number, ...args: string[]): void {
  const files = ['-f', pathTo('../docker-compose.yml'), '-f', pathTo('./docker-compose.yml')];
  const project = shard === 1 ? options.project : `${options.project}-${shard}`;
  const memoryMb = Math.round(options.databaseCpus * 640);
  execFileSync('docker', ['compose', '-p', project, ...files, ...args], {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      ...process.env,
      COMPOSE_PROGRESS: 'quiet',
      POSTGRES_PORT: String(options.ports.postgres + shard - 1),
      KAFKA_PORT: String(options.ports.kafka),
      KAFKA_UI_PORT: String(options.ports.kafkaUi),
      POSTGRES_PASSWORD: 'postgres',
      APP_DB_PASSWORD: 'payments_app',
      SHARD_COUNT: String(options.shards),
      POSTGRES_CPUS: String(options.databaseCpus),
      POSTGRES_MEMORY: `${memoryMb}m`,
      POSTGRES_BUFFERS: `${Math.round(memoryMb * 0.4)}MB`,
    },
  });
}

/** Tudo o que foi iniciado termina junto com este programa. */
const children: ChildProcess[] = [];
process.on('exit', () => children.forEach((child) => child.kill()));

/**
 * Inicia um programa Node com a saída em simulator/logs e espera pela linha do log que indica que
 * ele já está atendendo.
 */
export async function startProcess(
  name: string,
  { args, cwd, env, ready }: { args: string[]; cwd: string; env: NodeJS.ProcessEnv; ready: string },
): Promise<ChildProcess> {
  mkdirSync(pathTo('./logs'), { recursive: true });
  const log = createWriteStream(pathTo(`./logs/${name}.log`));
  const child = spawn(process.execPath, args, {
    cwd: pathTo(`../${cwd}`),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  child.stdout.pipe(log);
  child.stderr.pipe(log);

  await new Promise<void>((resolve, reject) => {
    const fail = () => reject(new Error(`${name} não iniciou; veja simulator/logs/${name}.log`));
    const timeout = setTimeout(fail, START_TIMEOUT_MS);
    child.once('exit', fail);
    let output = '';
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (!output.includes(ready)) return;
      clearTimeout(timeout);
      child.off('exit', fail);
      child.stdout.off('data', onData);
      resolve();
    };
    child.stdout.on('data', onData);
  });
  return child;
}

/**
 * Endereço deste computador na rede local. Conectar um soquete UDP não envia nada: só faz o
 * sistema dizer por qual placa de rede sairia. O destino é um endereço reservado para exemplos.
 */
async function lanAddress(): Promise<string> {
  const socket = createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.connect(9, '192.0.2.1', resolve);
    });
    const { address } = socket.address();
    // Fora das faixas de rede local, o painel ficaria aberto para a internet.
    if (!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address)) {
      throw new Error(`o endereço ${address} não é de uma rede local`);
    }
    return address;
  } catch (error) {
    throw new Error(`Não foi possível abrir o painel na rede: ${(error as Error).message}`, {
      cause: error,
    });
  } finally {
    socket.close();
  }
}

/**
 * Serve o painel já compilado e devolve o endereço dele. Com `onWifi`, atende só no endereço da
 * rede local, para abrir no celular; a API continua atendendo só neste computador, atrás do painel.
 */
export async function startPanel(options: {
  name: string;
  apiUrl: string;
  port: number;
  onWifi: boolean;
}): Promise<string> {
  const host = options.onWifi ? await lanAddress() : '127.0.0.1';
  // O Vite recusa servir o mesmo projeto duas vezes. Aqui é de propósito: o painel de cada
  // ambiente tem a própria porta e fala com a própria API.
  const flags = ['--host', host, `--port=${options.port}`, '--strictPort', '--bypass-lock'];
  const address = `http://${host}:${options.port}`;
  await startProcess(`${options.name}-risk-panel`, {
    args: ['../node_modules/vite/bin/vite.js', 'preview', ...flags],
    cwd: 'risk-panel',
    env: { API_URL: options.apiUrl },
    // O Vite avisa onde atende. O endereço não serve de sinal: no terminal, sai com cores no meio.
    ready: options.onWifi ? 'Network' : 'Local',
  });
  return address;
}

/** Sobe os três serviços de cada divisão e, com mais de uma, o gateway na frente delas. */
function startServices({
  project,
  ports,
  shards: count,
}: EnvironmentOptions): Promise<ChildProcess[]> {
  const ids = Array.from({ length: count }, (_, index) => index + 1);
  const apiPort = (id: number) => String(count === 1 ? ports.api : ports.api + id);
  const shared = {
    SHARD_COUNT: String(count),
    SHARD_API_URLS: ids.map((id) => `http://127.0.0.1:${apiPort(id)}`).join(','),
  };
  const listening = 'Nest application successfully started';
  const start = (service: string, id: number | null, ready: string, env: NodeJS.ProcessEnv) =>
    startProcess([project, service, ...(id && count > 1 ? [id] : [])].join('-'), {
      args: ['dist/main.js'],
      cwd: service,
      env: { ...shared, ...env },
      ready,
    });

  const services = ids.flatMap((id) => {
    const env = {
      SHARD_ID: String(id),
      DATABASE_URL: `postgresql://payments_app:payments_app@127.0.0.1:${ports.postgres + id - 1}/payments_db`,
      KAFKA_BROKERS: `127.0.0.1:${ports.kafka}`,
    };
    return [
      start('transaction-api', id, listening, {
        ...env,
        PORT: apiPort(id),
        IP_HASH_SECRET: 'segredo-usado-somente-em-ambientes-locais',
      }),
      start('fraud-engine', id, 'Consumindo', env),
      start('ledger-service', id, 'Consumindo', env),
    ];
  });
  if (count > 1) services.push(start('gateway', null, listening, { PORT: String(ports.api) }));
  return Promise.all(services);
}

async function connect(connectionString: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  return client;
}

/** Apaga os dados do ambiente, com quantas divisões ele tiver. */
export function destroyEnvironment(options: EnvironmentOptions): void {
  for (let shard = 1; shard <= MAX_SHARDS; shard += 1) compose(options, shard, 'down', '-v');
}

export async function startEnvironment(options: EnvironmentOptions): Promise<Environment> {
  const { ports, shards: count } = options;
  compose(options, 1, 'up', '-d', '--wait', 'postgres', 'kafka');
  for (let shard = 2; shard <= count; shard += 1) {
    compose(options, shard, 'up', '-d', '--wait', 'postgres');
  }
  compose(options, 1, 'run', '--rm', '-T', 'kafka-init');
  compose(options, 1, 'up', '-d', 'kafka-ui');

  const services = await startServices(options);
  const kafka = new kafkaClient.KafkaJS.Kafka({
    kafkaJS: {
      brokers: [`127.0.0.1:${ports.kafka}`],
      logLevel: kafkaClient.KafkaJS.logLevel.NOTHING,
    },
  });
  const kafkaAdmin = kafka.admin();
  await kafkaAdmin.connect();
  const shards = await Promise.all(
    Array.from({ length: count }, async (_, index): Promise<ShardConnection> => {
      const server = `127.0.0.1:${ports.postgres + index}/payments_db`;
      return {
        shard: new Shard(index + 1, count),
        loader: await connect(`postgresql://payments_app:payments_app@${server}`),
        admin: await connect(`postgresql://postgres:postgres@${server}`),
      };
    }),
  );

  async function messagesIn(topic: string): Promise<number> {
    const partitions = await kafkaAdmin.fetchTopicOffsets(topic);
    return partitions.reduce((sum, { high, low }) => sum + Number(high) - Number(low), 0);
  }

  /** Quantas mensagens um grupo já processou, pelo offset confirmado no Kafka. */
  async function handledBy(groupId: string, topic: string): Promise<number> {
    const [offsets] = await kafkaAdmin.fetchOffsets({ groupId, topics: [topic] }).catch(() => []); // o grupo só existe depois da primeira conexão
    return (offsets?.partitions ?? []).reduce((sum, p) => sum + Math.max(0, Number(p.offset)), 0);
  }

  async function progressOf({ shard }: ShardConnection): Promise<Progress> {
    const topic = (name: string) => shard.scoped(`payments.${name}.v1`);
    const approvedTopic = topic('transactions.approved');
    const [created, approved, flagged, deadLetters, transfers, settled] = await Promise.all([
      messagesIn(topic('transactions.created')),
      messagesIn(approvedTopic),
      messagesIn(topic('transactions.flagged')),
      messagesIn(topic('transactions.dlq')),
      count > 1 ? messagesIn(topic('transfers')) : 0,
      handledBy(shard.scoped('ledger-service'), approvedTopic),
    ]);
    return { created, approved, decided: approved + flagged, settled, transfers, deadLetters };
  }

  let lastAdvance = { at: performance.now(), handled: 0 };
  return {
    apiUrl: `http://127.0.0.1:${ports.api}`,
    shards,
    progress: async () => {
      if (services.some((service) => service.exitCode !== null)) {
        throw new Error('Um dos serviços caiu; veja simulator/logs');
      }
      const progress = await Promise.all(shards.map(progressOf));
      if (progress.some(({ deadLetters }) => deadLetters > 0)) {
        throw new Error('Há mensagens na DLQ; veja na Kafka UI');
      }
      const handled = progress.reduce((sum, p) => sum + p.decided + p.settled + p.transfers, 0);
      if (handled > lastAdvance.handled) lastAdvance = { at: performance.now(), handled };
      if (performance.now() - lastAdvance.at > STALL_TIMEOUT_MS) {
        throw new Error('Nenhum avanço em 2 minutos; veja simulator/logs');
      }
      return progress;
    },
    serviceStopped: Promise.race(services.map((service) => once(service, 'exit'))),
    stopServices: () => services.forEach((service) => service.kill()),
    close: async () => {
      await Promise.all([
        ...shards.flatMap(({ loader, admin }) => [loader.end(), admin.end()]),
        kafkaAdmin.disconnect(),
      ]);
    },
  };
}
