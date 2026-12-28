import { UnprocessableEntityException } from '@nestjs/common';
import type { PoolClient } from 'pg';

/**
 * Passa o valor do saldo disponível para o reservado, ou recusa a operação. A condição e a
 * subtração estão no mesmo UPDATE: dois pedidos simultâneos nunca gastam o mesmo dinheiro, porque
 * o segundo espera o primeiro e confere o saldo que sobrou.
 */
export async function holdFunds(
  client: PoolClient,
  accountId: string,
  amountCents: number | string,
): Promise<void> {
  const { rowCount } = await client.query(
    `UPDATE account_balances
        SET available_cents = available_cents - $2, held_cents = held_cents + $2,
            updated_at = NOW()
      WHERE account_id = $1 AND available_cents >= $2`,
    [accountId, amountCents],
  );
  if (rowCount === 0) {
    throw new UnprocessableEntityException({
      statusCode: 422,
      code: 'INSUFFICIENT_FUNDS',
      message: 'Saldo insuficiente',
    });
  }
}

/** Devolve ao disponível um valor reservado que não será mais usado. */
export async function releaseFunds(
  client: PoolClient,
  accountId: string,
  amountCents: number | string,
): Promise<void> {
  await client.query(
    `UPDATE account_balances
        SET available_cents = available_cents + $2, held_cents = held_cents - $2,
            updated_at = NOW()
      WHERE account_id = $1`,
    [accountId, amountCents],
  );
}
