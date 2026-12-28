import { Injectable } from '@nestjs/common';
import { Database } from '@payments/shared';

/** Contas do próprio banco nesta divisão, criadas no primeiro uso, uma por moeda. */
@Injectable()
export class InternalAccounts {
  private readonly known = new Map<string, string>();

  constructor(private readonly db: Database) {}

  platformFee(currency: string): Promise<string> {
    return this.account('PLATFORM_FEE', `platform-fee-${currency}`, currency);
  }

  /** Contrapartida do dinheiro que entra no banco. */
  bankCash(currency: string): Promise<string> {
    return this.account('BANK_CASH', `bank-cash-${currency}`, currency);
  }

  /**
   * Dinheiro a caminho de outra divisão ou vindo dela. Cada lado tem a sua conta, e as duas são
   * espelhos: somadas dão zero, menos o que ainda está no caminho. É assim que se descobre, sem
   * uma transação que atravesse dois bancos de dados, se algum centavo se perdeu entre eles.
   */
  inTransit(shard: number, currency: string): Promise<string> {
    return this.account('IN_TRANSIT', `in-transit-shard-${shard}-${currency}`, currency);
  }

  /**
   * Fica fora da transação do lote de propósito: se o lote fosse desfeito, o id guardado aqui
   * apontaria para uma conta que não existe.
   */
  private async account(type: string, externalRef: string, currency: string): Promise<string> {
    const known = this.known.get(externalRef);
    if (known) return known;

    await this.db.query(
      `INSERT INTO accounts (external_ref, account_type, currency)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [externalRef, type, currency],
    );
    const { rows } = await this.db.query<{ id: string }>(
      'SELECT id FROM accounts WHERE external_ref = $1',
      [externalRef],
    );
    this.known.set(externalRef, rows[0]!.id);
    return rows[0]!.id;
  }
}
