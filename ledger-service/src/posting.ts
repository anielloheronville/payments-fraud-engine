export interface LedgerEntry {
  accountId: string;
  type: 'DEBIT' | 'CREDIT';
  amountCents: bigint;
}

/** Tarifa em centavos, arredondada para o mais próximo. `feeBps` é em centésimos de por cento. */
export function calculateFee(amountCents: bigint, feeBps: number): bigint {
  return (amountCents * BigInt(feeBps) + 5_000n) / 10_000n;
}

/**
 * Partidas dobradas de uma compra: o débito do cliente é igual à soma dos créditos.
 *
 *   DÉBITO   cliente     valor da compra
 *   CRÉDITO  lojista     valor menos a tarifa
 *   CRÉDITO  plataforma  tarifa
 *
 * O líquido do lojista é calculado por diferença, e não por outro percentual: assim o
 * arredondamento nunca cria nem perde um centavo. O saldo de uma conta é a soma dos créditos
 * menos a dos débitos.
 */
export function postPurchase(
  amountCents: bigint,
  feeBps: number,
  accounts: { customer: string; merchant: string; platformFee: string },
): LedgerEntry[] {
  const fee = calculateFee(amountCents, feeBps);
  const entries: LedgerEntry[] = [
    { accountId: accounts.customer, type: 'DEBIT', amountCents },
    { accountId: accounts.merchant, type: 'CREDIT', amountCents: amountCents - fee },
    { accountId: accounts.platformFee, type: 'CREDIT', amountCents: fee },
  ];
  // Em valores muito pequenos a tarifa arredonda para zero, e o ledger não aceita linha zerada.
  return entries.filter((entry) => entry.amountCents > 0n);
}

/** Passagem do valor inteiro de uma conta para outra, sem tarifa: Pix e depósito. */
export function postTransfer(amountCents: bigint, from: string, to: string): LedgerEntry[] {
  return [
    { accountId: from, type: 'DEBIT', amountCents },
    { accountId: to, type: 'CREDIT', amountCents },
  ];
}

/** Estorno: as mesmas linhas com os lados trocados. Tudo é desfeito, inclusive a tarifa. */
export function postReversal(original: LedgerEntry[]): LedgerEntry[] {
  return original.map((entry) => ({
    ...entry,
    type: entry.type === 'DEBIT' ? 'CREDIT' : 'DEBIT',
  }));
}
