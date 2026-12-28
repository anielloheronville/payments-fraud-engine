import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Database, Shard } from '@payments/shared';
import type { Env } from '../config.js';

const LOOKUP_TIMEOUT_MS = 2_000;

/** O que uma divisão conta às outras sobre uma conta sua. O saldo fica de fora. */
export interface AccountCard {
  id: string;
  externalRef: string;
  type: string;
  currency: string;
  status: string;
}

/** Consulta contas de outras divisões, como um banco consulta o destino de um Pix. */
@Injectable()
export class AccountDirectory {
  private readonly logger = new Logger(AccountDirectory.name);
  private readonly apiUrls: string[];

  constructor(
    private readonly db: Database,
    private readonly shard: Shard,
    config: ConfigService<Env, true>,
  ) {
    this.apiUrls = config.get('SHARD_API_URLS', { infer: true });
  }

  /** Dados de uma conta desta divisão. */
  async find(id: string): Promise<AccountCard | undefined> {
    const { rows } = await this.db.query<AccountCard>(
      `SELECT id, external_ref AS "externalRef", account_type AS type, currency, status
         FROM accounts
        WHERE id = $1 AND is_local AND account_type IN ('CUSTOMER', 'MERCHANT')`,
      [id],
    );
    return rows[0];
  }

  /**
   * Atualiza a referência local a uma conta de outra divisão antes de usá-la em uma operação.
   *
   * Se a outra divisão não responder, vale o que já se sabe da conta: a operação segue, e o
   * dinheiro fica em trânsito até a divisão voltar. Só uma conta nunca vista precisa esperar.
   */
  async refresh(id: string, traceId: string): Promise<void> {
    if (this.shard.owns(id)) return;

    const shard = this.shard.shardOf(id);
    let card: AccountCard;
    try {
      const response = await fetch(`${this.apiUrls[shard - 1]}/internal/accounts/${id}`, {
        headers: { 'X-Request-Id': traceId },
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      });
      if (response.status === 404) return; // quem valida a operação responde ACCOUNT_NOT_FOUND
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      card = (await response.json()) as AccountCard;
    } catch (error) {
      this.logger.warn(`Divisão ${shard} não respondeu à consulta: ${(error as Error).message}`);
      const known = await this.db.query('SELECT 1 FROM accounts WHERE id = $1', [id]);
      if (known.rows.length > 0) return;
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'SHARD_UNAVAILABLE',
        message: 'Não foi possível consultar a conta de destino; tente de novo em instantes',
      });
    }

    await this.db.query(
      `INSERT INTO accounts AS a (id, external_ref, account_type, currency, status, is_local)
       VALUES ($1, $2, $3, $4, $5, FALSE)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, updated_at = NOW()
        WHERE NOT a.is_local AND a.status <> EXCLUDED.status`,
      [card.id, card.externalRef, card.type, card.currency, card.status],
    );
  }
}
