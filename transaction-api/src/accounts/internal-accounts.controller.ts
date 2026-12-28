import { Controller, Get, NotFoundException, Param, ParseUUIDPipe } from '@nestjs/common';
import { type AccountCard, AccountDirectory } from './account-directory.js';

/** Rotas para as outras divisões do banco. O gateway não as repassa a clientes. */
@Controller('internal/accounts')
export class InternalAccountsController {
  constructor(private readonly directory: AccountDirectory) {}

  @Get(':id')
  async findOne(@Param('id', ParseUUIDPipe) id: string): Promise<AccountCard> {
    const account = await this.directory.find(id);
    if (!account) throw new NotFoundException('Conta não encontrada');
    return account;
  }
}
