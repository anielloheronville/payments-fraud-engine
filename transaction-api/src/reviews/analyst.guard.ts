import { createHash, timingSafeEqual } from 'node:crypto';
import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import type { Env } from '../config.js';

/**
 * Identifica o analista pelo token do cabeçalho Authorization. Uma aprovação movimenta dinheiro,
 * então cada pessoa tem o próprio token: é ele que diz, na auditoria, quem decidiu.
 */
@Injectable()
export class AnalystGuard implements CanActivate {
  private readonly analysts: { name: string; digest: Buffer }[];

  constructor(config: ConfigService<Env, true>) {
    this.analysts = config
      .get('RISK_ANALYSTS', { infer: true })
      .map(({ name, token }) => ({ name, digest: digest(token) }));
  }

  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    const header = http.getRequest<Request>().header('authorization') ?? '';
    const received = digest(/^Bearer (\S+)$/i.exec(header)?.[1] ?? '');
    // Comparar resumos em tempo constante não revela, pela demora, quanto do token está certo.
    const analyst = this.analysts.find((known) => timingSafeEqual(known.digest, received));
    if (!analyst) throw new UnauthorizedException('Token de analista ausente ou inválido');

    http.getResponse<Response>().locals.analyst = analyst.name;
    return true;
  }
}

/** Nome do analista identificado pelo AnalystGuard. */
export const Analyst = createParamDecorator((_: unknown, context: ExecutionContext): string => {
  return context.switchToHttp().getResponse<Response>().locals.analyst as string;
});

function digest(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}
