import {
  Injectable,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CONSUMER_GROUPS, Database, EventConsumer, Shard, TOPICS } from '@payments/shared';
import type { Env } from './config.js';
import { LedgerService } from './ledger.service.js';
import { TransfersService } from './transfers.service.js';

@Injectable()
export class LedgerConsumer implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly consumers: EventConsumer[];

  constructor(
    db: Database,
    shard: Shard,
    ledger: LedgerService,
    transfers: TransfersService,
    config: ConfigService<Env, true>,
  ) {
    const brokers = config.get('KAFKA_BROKERS', { infer: true });
    this.consumers = [
      new EventConsumer(db, {
        brokers,
        shard,
        groupId: CONSUMER_GROUPS.ledger,
        topic: TOPICS.approved,
        handle: (client, events) => ledger.handle(client, events),
      }),
    ];
    if (shard.count > 1) {
      this.consumers.push(
        new EventConsumer(db, {
          brokers,
          shard,
          groupId: CONSUMER_GROUPS.transfers,
          topic: TOPICS.transfers,
          handle: (client, events) => transfers.handle(client, events),
        }),
      );
    }
  }

  onApplicationBootstrap(): void {
    this.consumers.forEach((consumer) => consumer.start());
  }

  async beforeApplicationShutdown(): Promise<void> {
    await Promise.all(this.consumers.map((consumer) => consumer.stop()));
  }
}
