import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const COMPOSE_FILE = fileURLToPath(new URL('../docker-compose.yml', import.meta.url));

/** TEST_STACK=2 usa um ambiente à parte, para rodar duas partes da suíte ao mesmo tempo. */
const STACK = Number(process.env.TEST_STACK ?? 1);
const POSTGRES_PORT = String(55_432 + STACK);
const KAFKA_PORT = String(59_091 + STACK);

/** Configuração dos serviços durante os testes. */
export const TEST_ENV = {
  DATABASE_URL: `postgresql://payments_app:payments_app@localhost:${POSTGRES_PORT}/payments_db`,
  KAFKA_BROKERS: `127.0.0.1:${KAFKA_PORT}`,
  IP_HASH_SECRET: 'segredo-usado-somente-nos-testes-automatizados',
  RISK_ANALYSTS: 'ana:token-da-ana-para-os-testes,bruno:token-do-bruno-para-os-testes',
  LIVE_READERS: 'vigia:token-do-vigia-para-os-testes',
  OUTBOX_RELAY_ENABLED: 'false', // cada teste liga o relay quando precisa
  OUTBOX_POLL_INTERVAL_MS: '50',
};

export const ADMIN_DATABASE_URL = `postgresql://postgres:postgres@localhost:${POSTGRES_PORT}/payments_db`;

/** Banco com o schema e sem dados, que serve de molde para outros. */
export const TEMPLATE_DATABASE = 'payments_template';

/** Executa o docker compose no projeto de testes, isolado do ambiente de desenvolvimento. */
export function compose(...args: string[]): void {
  execFileSync('docker', ['compose', '-p', `payments-test-${STACK}`, '-f', COMPOSE_FILE, ...args], {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      ...process.env,
      COMPOSE_PROGRESS: 'quiet',
      POSTGRES_PORT,
      KAFKA_PORT,
      POSTGRES_PASSWORD: 'postgres',
      APP_DB_PASSWORD: 'payments_app',
    },
  });
}
