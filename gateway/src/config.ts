import { ACCOUNT_GROUPS, EnvReader } from '@payments/shared';

export interface Env {
  HOST: string;
  PORT: number;
  /** Endereço da API de cada divisão, na ordem. */
  SHARD_API_URLS: string[];
}

export function validateEnv(raw: Record<string, unknown>): Env {
  const reader = new EnvReader(raw);
  const count = reader.integer('SHARD_COUNT', { fallback: 1, min: 1, max: ACCOUNT_GROUPS });
  const env: Env = {
    HOST: reader.text('HOST', { fallback: '127.0.0.1' }),
    PORT: reader.integer('PORT', { fallback: 4000, min: 0, max: 65535 }),
    SHARD_API_URLS: reader.urls('SHARD_API_URLS', count),
  };
  reader.assertValid();
  return env;
}
