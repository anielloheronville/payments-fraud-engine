import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { StatementQuery } from './accounts.dto.js';
import { AccountsService, type BalanceView, type StatementView } from './accounts.service.js';

@Controller('v1/accounts')
export class AccountsController {
  constructor(private readonly accounts: AccountsService) {}

  @Get(':id/balance')
  balance(@Param('id', ParseUUIDPipe) id: string): Promise<BalanceView> {
    return this.accounts.balance(id);
  }

  @Get(':id/statement')
  statement(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: StatementQuery,
  ): Promise<StatementView> {
    return this.accounts.statement(id, query);
  }
}
