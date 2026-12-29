import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { TokenList } from '../common/token-list.js';
import type { Env } from '../config.js';

/**
 * Identifica o analista pelo token do cabeçalho Authorization. Uma aprovação movimenta dinheiro,
 * então cada pessoa tem o próprio token: é ele que diz, na auditoria, quem decidiu.
 */
@Injectable()
export class AnalystGuard implements CanActivate {
  private readonly analysts: TokenList;

  constructor(config: ConfigService<Env, true>) {
    this.analysts = new TokenList(config.get('RISK_ANALYSTS', { infer: true }));
  }

  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    const analyst = this.analysts.owner(http.getRequest<Request>().header('authorization'));
    if (!analyst) throw new UnauthorizedException('Token de analista ausente ou inválido');

    http.getResponse<Response>().locals.analyst = analyst;
    return true;
  }
}

/** Nome do analista identificado pelo AnalystGuard. */
export const Analyst = createParamDecorator((_: unknown, context: ExecutionContext): string => {
  return context.switchToHttp().getResponse<Response>().locals.analyst as string;
});
