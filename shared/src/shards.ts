import { createHash } from 'node:crypto';
import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EnvReader } from './env.js';

/**
 * As contas são separadas em 256 grupos, e cada divisão (shard) do banco cuida de uma faixa deles.
 * O grupo de uma conta nunca muda; o que muda, quando o banco cresce, é a divisão que cuida dele.
 * Ao dobrar a quantidade de divisões, cada uma só precisa passar adiante metade dos seus grupos.
 */
export const ACCOUNT_GROUPS = 256;

/** O resumo espalha as contas por igual, mesmo que os ids sejam parecidos entre si. */
export function groupOf(accountId: string): number {
  return createHash('md5').update(accountId.toLowerCase()).digest()[0]!;
}

/** Divisão, de 1 a `count`, que guarda o saldo e as transações de uma conta. */
export function shardOf(accountId: string, count: number): number {
  return Math.floor((groupOf(accountId) * count) / ACCOUNT_GROUPS) + 1;
}

export interface ShardEnv {
  SHARD_ID: number;
  SHARD_COUNT: number;
}

export function readShardEnv(reader: EnvReader): ShardEnv {
  const count = reader.integer('SHARD_COUNT', { fallback: 1, min: 1, max: ACCOUNT_GROUPS });
  return {
    SHARD_COUNT: count,
    SHARD_ID: reader.integer('SHARD_ID', { fallback: 1, min: 1, max: count }),
  };
}

/** A divisão em que este processo trabalha. */
export class Shard {
  constructor(
    readonly id: number,
    readonly count: number,
  ) {}

  owns(accountId: string): boolean {
    return this.shardOf(accountId) === this.id;
  }

  shardOf(accountId: string): number {
    return shardOf(accountId, this.count);
  }

  /**
   * Nome de um tópico ou grupo de consumo dentro de uma divisão. Cada uma tem os seus, para que o
   * acúmulo ou a queda de uma não atrase as outras. Um banco sem divisões usa os nomes simples.
   */
  scoped(name: string, shard = this.id): string {
    return this.count === 1 ? name : `shard-${shard}.${name}`;
  }
}

@Global()
@Module({
  providers: [
    {
      provide: Shard,
      inject: [ConfigService],
      useFactory: (config: ConfigService<ShardEnv, true>) =>
        new Shard(
          config.get('SHARD_ID', { infer: true }),
          config.get('SHARD_COUNT', { infer: true }),
        ),
    },
  ],
  exports: [Shard],
})
export class ShardModule {}
