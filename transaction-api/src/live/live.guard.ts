import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { TokenList } from '../common/token-list.js';
import type { Env } from '../config.js';

/**
 * A tela "Ao vivo" só tem totais, sem dado de cliente. Além dos analistas, pode lê-la quem
 * monitora o banco, como o vigia de alertas: o token dele não serve para decidir uma revisão.
 */
@Injectable()
export class LiveGuard implements CanActivate {
  private readonly readers: TokenList;

  constructor(config: ConfigService<Env, true>) {
    this.readers = new TokenList([
      ...config.get('RISK_ANALYSTS', { infer: true }),
      ...config.get('LIVE_READERS', { infer: true }),
    ]);
  }

  canActivate(context: ExecutionContext): boolean {
    const header = context.switchToHttp().getRequest<Request>().header('authorization');
    if (!this.readers.owner(header)) throw new UnauthorizedException('Token ausente ou inválido');
    return true;
  }
}
