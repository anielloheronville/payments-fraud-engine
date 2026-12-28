import {
  Injectable,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CONSUMER_GROUPS, Database, EventConsumer, Shard, TOPICS } from '@payments/shared';
import type { Env } from './config.js';
import { FraudService } from './fraud.service.js';

@Injectable()
export class FraudConsumer implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly consumer: EventConsumer;

  constructor(db: Database, shard: Shard, fraud: FraudService, config: ConfigService<Env, true>) {
    this.consumer = new EventConsumer(db, {
      shard,
      brokers: config.get('KAFKA_BROKERS', { infer: true }),
      groupId: CONSUMER_GROUPS.fraud,
      topic: TOPICS.created,
      handle: (client, events) => fraud.handle(client, events),
    });
  }

  onApplicationBootstrap(): void {
    this.consumer.start();
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.consumer.stop();
  }
}
