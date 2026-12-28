import { Body, Controller, Get, HttpStatus, Param, ParseUUIDPipe, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { TraceId } from '../common/request-trace.js';
import { CreateTransactionDto } from './create-transaction.dto.js';
import { IdempotencyKey } from './idempotency-key.decorator.js';
import {
  type CreateResult,
  type TransactionView,
  TransactionsService,
} from './transactions.service.js';
import { CreateDepositDto, CreatePixDto } from './transfers.dto.js';

/** Todas as criações respondem 201, ou 200 com a transação original quando o pedido é repetido. */
@Controller('v1')
export class TransactionsController {
  constructor(private readonly transactions: TransactionsService) {}

  /** Compra com cartão. */
  @Post('transactions')
  async purchase(
    @Body() body: CreateTransactionDto,
    @IdempotencyKey() idempotencyKey: string,
    @TraceId() traceId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TransactionView> {
    return respond(res, await this.transactions.purchase(body, idempotencyKey, traceId));
  }

  @Post('pix')
  async pix(
    @Body() body: CreatePixDto,
    @IdempotencyKey() idempotencyKey: string,
    @TraceId() traceId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TransactionView> {
    return respond(res, await this.transactions.pix(body, idempotencyKey, traceId));
  }

  @Post('deposits')
  async deposit(
    @Body() body: CreateDepositDto,
    @IdempotencyKey() idempotencyKey: string,
    @TraceId() traceId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TransactionView> {
    return respond(res, await this.transactions.deposit(body, idempotencyKey, traceId));
  }

  /** Estorna o valor inteiro. Não pede Idempotency-Key: cada transação só tem um estorno. */
  @Post('transactions/:id/refund')
  async refund(
    @Param('id', ParseUUIDPipe) id: string,
    @TraceId() traceId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TransactionView> {
    return respond(res, await this.transactions.refund(id, traceId));
  }

  @Get('transactions/:id')
  findOne(@Param('id', ParseUUIDPipe) id: string): Promise<TransactionView> {
    return this.transactions.findById(id);
  }
}

function respond(res: Response, { transaction, replayed }: CreateResult): TransactionView {
  if (replayed) res.status(HttpStatus.OK).setHeader('Idempotency-Replayed', 'true');
  return transaction;
}
