import { type Credential, EnvReader, readShardEnv, type ShardEnv } from '@payments/shared';

export interface Env extends ShardEnv {
  HOST: string;
  PORT: number;
  DATABASE_URL: string;
  KAFKA_BROKERS: string;
  IP_HASH_SECRET: string;
  RISK_ANALYSTS: Credential[];
  /** Quem só lê a tela "Ao vivo": serviços de monitoramento, sem acesso à revisão. */
  LIVE_READERS: Credential[];
  OUTBOX_RELAY_ENABLED: boolean;
  OUTBOX_POLL_INTERVAL_MS: number;
  /** Meta de prazo da tela "Ao vivo": em quanto tempo uma operação deve ser liquidada. */
  SETTLE_TARGET_MS: number;
  /** Endereço da API de cada divisão, na ordem. Só existe com o banco dividido. */
  SHARD_API_URLS: string[];
}

export function validateEnv(raw: Record<string, unknown>): Env {
  const reader = new EnvReader(raw);
  const shard = readShardEnv(reader);
  const env: Env = {
    ...shard,
    SHARD_API_URLS: shard.SHARD_COUNT > 1 ? reader.urls('SHARD_API_URLS', shard.SHARD_COUNT) : [],
    HOST: reader.text('HOST', { fallback: '127.0.0.1' }),
    PORT: reader.integer('PORT', { fallback: 3000, min: 0, max: 65535 }),
    DATABASE_URL: reader.text('DATABASE_URL'),
    KAFKA_BROKERS: reader.text('KAFKA_BROKERS'),
    IP_HASH_SECRET: reader.text('IP_HASH_SECRET', { minLength: 32 }),
    RISK_ANALYSTS: reader.credentials('RISK_ANALYSTS'),
    LIVE_READERS: reader.credentials('LIVE_READERS'),
    OUTBOX_RELAY_ENABLED: reader.flag('OUTBOX_RELAY_ENABLED', true),
    OUTBOX_POLL_INTERVAL_MS: reader.integer('OUTBOX_POLL_INTERVAL_MS', {
      fallback: 500,
      min: 10,
      max: 60_000,
    }),
    SETTLE_TARGET_MS: reader.integer('SETTLE_TARGET_MS', {
      fallback: 3_000,
      min: 100,
      max: 600_000,
    }),
  };
  reader.assertValid();
  return env;
}
