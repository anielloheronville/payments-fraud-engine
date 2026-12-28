import { Module } from '@nestjs/common';
import { AccountDirectory } from './account-directory.js';
import { AccountsController } from './accounts.controller.js';
import { AccountsService } from './accounts.service.js';
import { InternalAccountsController } from './internal-accounts.controller.js';

@Module({
  controllers: [AccountsController, InternalAccountsController],
  providers: [AccountsService, AccountDirectory],
  exports: [AccountDirectory],
})
export class AccountsModule {}
