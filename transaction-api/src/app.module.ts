import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule, ShardModule } from '@payments/shared';
import { AccountsModule } from './accounts/accounts.module.js';
import { validateEnv } from './config.js';
import { HealthController } from './health/health.controller.js';
import { LiveModule } from './live/live.module.js';
import { OutboxModule } from './outbox/outbox.module.js';
import { ReviewsModule } from './reviews/reviews.module.js';
import { TransactionsModule } from './transactions/transactions.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    DatabaseModule.forService('transaction-api'),
    ShardModule,
    OutboxModule,
    AccountsModule,
    TransactionsModule,
    ReviewsModule,
    LiveModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
