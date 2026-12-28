import { EnvReader, readShardEnv, type ShardEnv } from '@payments/shared';

export interface Env extends ShardEnv {
  DATABASE_URL: string;
  KAFKA_BROKERS: string;
  LEDGER_FEE_BPS: number;
}

export function validateEnv(raw: Record<string, unknown>): Env {
  const reader = new EnvReader(raw);
  const env: Env = {
    ...readShardEnv(reader),
    DATABASE_URL: reader.text('DATABASE_URL'),
    KAFKA_BROKERS: reader.text('KAFKA_BROKERS'),
    LEDGER_FEE_BPS: reader.integer('LEDGER_FEE_BPS', { fallback: 299, min: 0, max: 10_000 }),
  };
  reader.assertValid();
  return env;
}
