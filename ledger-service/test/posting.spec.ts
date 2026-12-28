import { describe, expect, it } from 'vitest';
import { type LedgerEntry, postPurchase, postReversal, postTransfer } from '../src/posting.js';

const accounts = { customer: 'cliente', merchant: 'lojista', platformFee: 'tarifa' };
const describeEntries = (entries: LedgerEntry[]) =>
  entries.map((entry) => `${entry.type} ${entry.accountId} ${entry.amountCents}`);
const purchase = (amount: bigint, feeBps: number) =>
  describeEntries(postPurchase(amount, feeBps, accounts));

describe('partidas dobradas', () => {
  it('debita o cliente e credita lojista e tarifa', () => {
    expect(purchase(150_000n, 299)).toEqual([
      'DEBIT cliente 150000',
      'CREDIT lojista 145515',
      'CREDIT tarifa 4485',
    ]);
  });

  it('omite linhas zeradas', () => {
    expect(purchase(10n, 299)).toEqual(['DEBIT cliente 10', 'CREDIT lojista 10']); // tarifa de 0,299
    expect(purchase(100n, 0)).toEqual(['DEBIT cliente 100', 'CREDIT lojista 100']);
    expect(purchase(100n, 10_000)).toEqual(['DEBIT cliente 100', 'CREDIT tarifa 100']);
  });

  it('fecha para qualquer valor e tarifa, sem criar nem perder centavos', () => {
    const amounts = [1n, 16n, 17n, 99n, 101n, 12_345n, 9_007_199_254_740_991n];
    for (const amount of amounts) {
      for (let feeBps = 0; feeBps <= 10_000; feeBps += 37) {
        const total = { DEBIT: 0n, CREDIT: 0n };
        for (const entry of postPurchase(amount, feeBps, accounts)) {
          total[entry.type] += entry.amountCents;
        }
        expect(total).toEqual({ DEBIT: amount, CREDIT: amount });
      }
    }
  });

  it('transfere o valor inteiro, sem tarifa', () => {
    expect(describeEntries(postTransfer(500n, 'ana', 'bia'))).toEqual([
      'DEBIT ana 500',
      'CREDIT bia 500',
    ]);
  });

  it('estorna trocando os lados de cada linha', () => {
    expect(describeEntries(postReversal(postPurchase(150_000n, 299, accounts)))).toEqual([
      'CREDIT cliente 150000',
      'DEBIT lojista 145515',
      'DEBIT tarifa 4485',
    ]);
  });
});
