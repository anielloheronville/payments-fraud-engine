import { HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { shardOf } from '@payments/shared';
import type { Request, Response } from 'express';
import type { Env } from './config.js';

const TIMEOUT_MS = 10_000;
const FORWARDED_HEADERS = ['authorization', 'idempotency-key', 'x-request-id'];
const RETURNED_HEADERS = ['idempotency-replayed', 'x-request-id'];

/** Um pedido pronto para ser mandado a qualquer divisão. */
interface ShardRequest {
  method: string;
  path: string;
  headers: Headers;
  body?: string;
}

interface ShardResponse {
  shard: number;
  status: number;
  headers: Headers;
  body: unknown;
}

/** O que o gateway precisa saber de uma transação para achar a divisão dela. */
interface LocatedTransaction {
  accountId: string;
  counterpartyId: string | null;
}

export class ShardUnavailableException extends HttpException {
  constructor(readonly shard: number) {
    super(
      {
        statusCode: 503,
        code: 'SHARD_UNAVAILABLE',
        message: 'Esta parte do banco está fora do ar; tente de novo em instantes',
      },
      503,
    );
  }
}

@Injectable()
export class ShardClient {
  private readonly logger = new Logger(ShardClient.name);
  private readonly apiUrls: string[];

  constructor(config: ConfigService<Env, true>) {
    this.apiUrls = config.get('SHARD_API_URLS', { infer: true });
  }

  shardOf(accountId: string): number {
    return shardOf(accountId, this.apiUrls.length);
  }

  /** Repassa o pedido à divisão e devolve ao cliente a resposta dela, sem alterá-la. */
  async forward(shard: number, req: Request, res: Response): Promise<unknown> {
    const response = await this.send(shard, toShardRequest(req));
    for (const name of RETURNED_HEADERS) {
      const value = response.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    res.status(response.status);
    return response.body;
  }

  /**
   * Repassa o pedido a todas as divisões. As que não respondem, ou respondem que falharam (o banco
   * de dados delas pode ter parado), são informadas à parte.
   */
  forwardToAll(req: Request) {
    return this.sendToAll(toShardRequest(req));
  }

  /**
   * Descobre as contas de uma transação, perguntando a todas as divisões: o id não diz em qual
   * ela está. Entre divisões a transação aparece em duas, mas as contas são as mesmas nas duas.
   */
  async locate(id: string): Promise<LocatedTransaction> {
    const { responses, unavailable } = await this.sendToAll({
      method: 'GET',
      path: `/v1/transactions/${id}`,
      headers: new Headers(),
    });
    const found = responses.find(({ status }) => status === 200);
    if (found) return found.body as LocatedTransaction;
    // Sem todas as respostas, não dá para afirmar que a transação não existe.
    if (unavailable.length > 0) throw new ShardUnavailableException(unavailable[0]!);
    throw new NotFoundException('Transação não encontrada');
  }

  private async sendToAll(
    request: ShardRequest,
  ): Promise<{ responses: ShardResponse[]; unavailable: number[] }> {
    const results = await Promise.allSettled(
      this.apiUrls.map((_, index) => this.send(index + 1, request)),
    );
    const responses: ShardResponse[] = [];
    const unavailable: number[] = [];
    results.forEach((result, index) => {
      if (result.status === 'fulfilled' && result.value.status < 500) responses.push(result.value);
      else unavailable.push(index + 1);
    });
    return { responses, unavailable };
  }

  private async send(shard: number, { path, ...init }: ShardRequest): Promise<ShardResponse> {
    try {
      const response = await fetch(`${this.apiUrls[shard - 1]}${path}`, {
        ...init,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await response.text();
      return {
        shard,
        status: response.status,
        headers: response.headers,
        body: text === '' ? undefined : JSON.parse(text),
      };
    } catch (error) {
      this.logger.error(`Divisão ${shard} não respondeu: ${(error as Error).message}`);
      throw new ShardUnavailableException(shard);
    }
  }
}

/** Repassa o conteúdo como chegou: quem valida é a API da divisão. */
function toShardRequest(req: Request): ShardRequest {
  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = req.header(name);
    if (value) headers.set(name, value);
  }
  const request: ShardRequest = { method: req.method, path: req.originalUrl, headers };
  if (req.method === 'POST' && req.body !== undefined) {
    headers.set('content-type', 'application/json');
    request.body = JSON.stringify(req.body);
  }
  return request;
}
