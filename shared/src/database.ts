import {
  Global,
  Logger,
  Module,
  type DynamicModule,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import pg from 'pg';

/** O banco não respondeu ou a conexão caiu: o problema não está nos dados sendo gravados. */
export class DatabaseUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`Banco de dados indisponível: ${(cause as Error).message}`, { cause });
    this.name = 'DatabaseUnavailableError';
  }
}

export class Database implements OnApplicationShutdown {
  private readonly logger = new Logger(Database.name);
  private readonly pool: pg.Pool;

  constructor(connectionString: string, serviceName: string) {
    this.pool = new pg.Pool({
      connectionString,
      application_name: serviceName,
      max: 10,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 10_000,
      // O JIT só compensa em consultas analíticas longas. Com as tabelas na casa dos milhões, o
      // PostgreSQL passa a ligá-lo nas consultas do lote de fraude, e compilar leva 860 ms para
      // uma execução de 13 ms.
      options: '-c jit=off',
    });
    // Sem este tratamento, a queda de uma conexão ociosa derruba o processo.
    this.pool.on('error', (error) => this.logger.error(`Conexão ociosa perdida: ${error.message}`));
  }

  query<Row extends pg.QueryResultRow>(sql: string, params?: unknown[]) {
    return this.pool.query<Row>(sql, params);
  }

  /** Executa `work` em uma transação: COMMIT se terminar, ROLLBACK se lançar erro. */
  async transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect().catch((error: unknown) => {
      throw new DatabaseUnavailableError(error);
    });
    // Uma conexão emprestada também emite 'error' ao cair. A consulta em andamento já rejeita;
    // este tratamento só evita que o evento derrube o processo.
    const ignore = () => {};
    client.on('error', ignore);

    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError: Error) => (broken = rollbackError));
      // Se nem o ROLLBACK funciona, a conexão caiu; ela é descartada do pool logo abaixo.
      throw broken ? new DatabaseUnavailableError(error) : error;
    } finally {
      client.off('error', ignore);
      client.release(broken);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}

@Global()
@Module({})
export class DatabaseModule {
  static forService(serviceName: string): DynamicModule {
    return {
      module: DatabaseModule,
      providers: [
        {
          provide: Database,
          inject: [ConfigService],
          useFactory: (config: ConfigService<{ DATABASE_URL: string }, true>) =>
            new Database(config.get('DATABASE_URL', { infer: true }), serviceName),
        },
      ],
      exports: [Database],
    };
  }
}
