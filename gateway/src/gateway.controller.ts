import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isUuid, type LiveSnapshot } from '@payments/shared';
import type { Request, Response } from 'express';
import { mergeLive } from './live.js';
import { mergeQueues, type ReviewQueue } from './review-queue.js';
import { ShardClient } from './shard-client.js';

/**
 * Entrada única do banco dividido. Quem chama não sabe que há divisões: as rotas e as respostas
 * são as mesmas da Transaction API.
 */
@Controller()
export class GatewayController {
  constructor(private readonly shards: ShardClient) {}

  /** Uma operação nasce na divisão de quem paga, onde o saldo é reservado. */
  @Post(['v1/transactions', 'v1/pix', 'v1/deposits'])
  create(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const accountId = (req.body as { accountId?: unknown } | undefined)?.accountId;
    // Um pedido sem conta válida pode ir para qualquer divisão: todas respondem o mesmo erro.
    return this.shards.forward(isUuid(accountId) ? this.shards.shardOf(accountId) : 1, req, res);
  }

  @Get(['v1/accounts/:id/balance', 'v1/accounts/:id/statement'])
  account(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.shards.forward(this.shards.shardOf(id), req, res);
  }

  /** A situação que vale é a da divisão de quem pagou; a outra só tem uma cópia. */
  @Get(['v1/transactions/:id', 'v1/reviews/:id'])
  findOne(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.forwardToPayer(id, req, res);
  }

  @Post('v1/reviews/:id/decision')
  decide(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.forwardToPayer(id, req, res);
  }

  /** O estorno nasce na divisão de quem recebeu, que agora é quem paga. */
  @Post('v1/transactions/:id/refund')
  async refund(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { accountId, counterpartyId } = await this.shards.locate(id);
    return this.shards.forward(this.shards.shardOf(counterpartyId ?? accountId), req, res);
  }

  @Get('v1/reviews')
  queue(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.askAll<ReviewQueue>(req, res, (queues, unavailable) =>
      mergeQueues(queues, req.query.sort, unavailable),
    );
  }

  @Get('v1/live')
  live(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.askAll<LiveSnapshot>(req, res, mergeLive);
  }

  /** Os analistas são os mesmos em todas as divisões: basta uma responder. */
  @Get('v1/me')
  async me(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { responses } = await this.shards.forwardToAll(req);
    const answer = responses[0];
    if (!answer) throw allUnavailable();
    res.status(answer.status);
    return answer.body;
  }

  @Get('health')
  async health(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { responses, unavailable } = await this.shards.forwardToAll(req);
    const healthy = unavailable.length === 0;
    if (!healthy) res.status(503);
    return {
      status: healthy ? 'ok' : 'degraded',
      shards: [
        ...responses.map(({ shard, body }) => ({ shard, ...(body as object) })),
        ...unavailable.map((shard) => ({ shard, status: 'unavailable' })),
      ].toSorted((a, b) => a.shard - b.shard),
    };
  }

  /** Pergunta a todas as divisões e junta as respostas das que atenderam. */
  private async askAll<Answer>(
    req: Request,
    res: Response,
    merge: (answers: Answer[], unavailable: number[]) => unknown,
  ) {
    const { responses, unavailable } = await this.shards.forwardToAll(req);
    const refused = responses.find(({ status }) => status !== 200);
    if (refused) {
      res.status(refused.status); // token ou filtro inválido: o mesmo erro em todas
      return refused.body;
    }
    if (responses.length === 0) throw allUnavailable();
    return merge(
      responses.map(({ body }) => body as Answer),
      unavailable,
    );
  }

  private async forwardToPayer(id: string, req: Request, res: Response) {
    const { accountId } = await this.shards.locate(id);
    return this.shards.forward(this.shards.shardOf(accountId), req, res);
  }
}

function allUnavailable(): ServiceUnavailableException {
  return new ServiceUnavailableException('Nenhuma divisão do banco respondeu');
}
