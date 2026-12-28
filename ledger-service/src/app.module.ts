import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule, Outbox, ShardModule } from '@payments/shared';
import { validateEnv } from './config.js';
import { InternalAccounts } from './internal-accounts.js';
import { LedgerConsumer } from './ledger.consumer.js';
import { LedgerService } from './ledger.service.js';
import { TransfersService } from './transfers.service.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    DatabaseModule.forService('ledger-service'),
    ShardModule,
  ],
  providers: [Outbox, InternalAccounts, LedgerService, TransfersService, LedgerConsumer],
})
export class AppModule {}
