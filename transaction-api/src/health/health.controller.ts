import { Controller, Get, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Database } from '@payments/shared';

@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(private readonly db: Database) {}

  /**
   * A API depende só do banco para aceitar pagamentos. O atraso do outbox é informado à parte:
   * se crescer, o Kafka ou o relay está com problema, mas nenhum evento foi perdido. O mesmo vale
   * para o dinheiro em trânsito: se ficar parado, a divisão de destino não está respondendo.
   */
  @Get()
  async check() {
    try {
      const { rows } = await this.db.query<{ pending: number; oldest: number }>(
        `SELECT COUNT(*)::int AS pending,
                COALESCE(EXTRACT(EPOCH FROM NOW() - MIN(created_at)), 0)::int AS oldest
           FROM outbox_events
          WHERE published_at IS NULL`,
      );
      const transit = await this.db.query<{ count: number; oldest: number }>(
        `SELECT COUNT(*)::int AS count,
                COALESCE(EXTRACT(EPOCH FROM NOW() - MIN(updated_at)), 0)::int AS oldest
           FROM transactions
          WHERE status = 'IN_TRANSIT'`,
      );
      return {
        status: 'ok',
        outbox: { pending: rows[0]!.pending, oldestPendingSeconds: rows[0]!.oldest },
        inTransit: { count: transit.rows[0]!.count, oldestSeconds: transit.rows[0]!.oldest },
      };
    } catch (error) {
      this.logger.error(`Banco indisponível: ${(error as Error).message}`);
      throw new ServiceUnavailableException('Banco de dados indisponível');
    }
  }
}
