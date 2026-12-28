import { describe, expect, it } from 'vitest';
import { assessRisk } from '../src/risk-rules.js';

const limits = { maxAmountCents: 1_000, maxCountInWindow: 3, maxTotalInWindowCents: 2_000 };
const assess = (amountCents: number, countInWindow: number, totalInWindowCents: number) => {
  const { status, score, reasons } = assessRisk(
    { amountCents, countInWindow, totalInWindowCents },
    limits,
  );
  return [status, score, reasons.map((reason) => reason.rule)];
};

describe('regras de risco', () => {
  it.each([
    ['exatamente nos limites', [1_000, 3, 2_000], ['APPROVED', 0, []]],
    ['valor alto', [1_001, 1, 1_001], ['FLAGGED', 50, ['HIGH_AMOUNT']]],
    ['muitas compras', [10, 4, 40], ['FLAGGED', 60, ['VELOCITY_COUNT']]],
    ['total alto na janela', [900, 3, 2_001], ['FLAGGED', 50, ['VELOCITY_AMOUNT']]],
    [
      'todas as regras, com teto de 100 pontos',
      [1_001, 4, 2_001],
      ['FLAGGED', 100, ['HIGH_AMOUNT', 'VELOCITY_COUNT', 'VELOCITY_AMOUNT']],
    ],
  ] as const)('%s', (_, [amount, count, total], expected) => {
    expect(assess(amount, count, total)).toEqual(expected);
  });

  it('informa o valor observado e o limite', () => {
    const { reasons } = assessRisk(
      { amountCents: 1_500, countInWindow: 1, totalInWindowCents: 1_500 },
      limits,
    );
    expect(reasons).toEqual([{ rule: 'HIGH_AMOUNT', points: 50, observed: 1_500, limit: 1_000 }]);
  });
});
