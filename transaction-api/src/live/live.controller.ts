import { Controller, Get, UseGuards } from '@nestjs/common';
import type { LiveSnapshot } from '@payments/shared';
import { AnalystGuard } from '../reviews/analyst.guard.js';
import { LiveService } from './live.service.js';

@Controller('v1')
@UseGuards(AnalystGuard)
export class LiveController {
  constructor(private readonly live: LiveService) {}

  /** Como a operação está agora: prazo, volume e filas. É o que a tela "Ao vivo" mostra. */
  @Get('live')
  snapshot(): Promise<LiveSnapshot> {
    return this.live.snapshot();
  }
}
