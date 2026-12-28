import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule, Outbox, ShardModule } from '@payments/shared';
import { validateEnv } from './config.js';
import { FraudConsumer } from './fraud.consumer.js';
import { FraudService } from './fraud.service.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    DatabaseModule.forService('fraud-engine'),
    ShardModule,
  ],
  providers: [Outbox, FraudService, FraudConsumer],
})
export class AppModule {}
