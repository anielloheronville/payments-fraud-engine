import { EnvReader, readShardEnv, type ShardEnv } from '@payments/shared';

export interface Env extends ShardEnv {
  DATABASE_URL: string;
  KAFKA_BROKERS: string;
  FRAUD_MAX_AMOUNT_CENTS: number;
  FRAUD_WINDOW_MINUTES: number;
  FRAUD_MAX_COUNT_IN_WINDOW: number;
  FRAUD_MAX_TOTAL_IN_WINDOW_CENTS: number;
}

export function validateEnv(raw: Record<string, unknown>): Env {
  const reader = new EnvReader(raw);
  const cents = (name: string, fallback: number) =>
    reader.integer(name, { fallback, min: 1, max: Number.MAX_SAFE_INTEGER });

  const env: Env = {
    ...readShardEnv(reader),
    DATABASE_URL: reader.text('DATABASE_URL'),
    KAFKA_BROKERS: reader.text('KAFKA_BROKERS'),
    FRAUD_MAX_AMOUNT_CENTS: cents('FRAUD_MAX_AMOUNT_CENTS', 500_000),
    FRAUD_WINDOW_MINUTES: reader.integer('FRAUD_WINDOW_MINUTES', {
      fallback: 5,
      min: 1,
      max: 1440,
    }),
    FRAUD_MAX_COUNT_IN_WINDOW: reader.integer('FRAUD_MAX_COUNT_IN_WINDOW', {
      fallback: 5,
      min: 1,
      max: 10_000,
    }),
    FRAUD_MAX_TOTAL_IN_WINDOW_CENTS: cents('FRAUD_MAX_TOTAL_IN_WINDOW_CENTS', 1_000_000),
  };
  reader.assertValid();
  return env;
}
