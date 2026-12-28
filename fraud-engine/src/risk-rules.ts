import type { RiskReason } from '@payments/shared';

export interface RiskLimits {
  maxAmountCents: number;
  maxCountInWindow: number;
  maxTotalInWindowCents: number;
}

/** O que a conta movimentou na janela de tempo, incluindo a transação avaliada. */
export interface RiskFacts {
  amountCents: number;
  countInWindow: number;
  totalInWindowCents: number;
}

export interface RiskAssessment {
  status: 'APPROVED' | 'FLAGGED';
  score: number;
  reasons: RiskReason[];
}

const FLAG_THRESHOLD = 50;
const MAX_SCORE = 100;

/**
 * Soma os pontos das regras violadas. Hoje qualquer uma basta para pedir revisão manual; a
 * pontuação serve para o analista começar pelos casos que violam mais de uma.
 */
export function assessRisk(facts: RiskFacts, limits: RiskLimits): RiskAssessment {
  const rules: RiskReason[] = [
    {
      rule: 'HIGH_AMOUNT',
      points: 50,
      observed: facts.amountCents,
      limit: limits.maxAmountCents,
    },
    {
      // Muitas compras em sequência é o padrão de quem testa cartões roubados.
      rule: 'VELOCITY_COUNT',
      points: 60,
      observed: facts.countInWindow,
      limit: limits.maxCountInWindow,
    },
    {
      // Pega quem divide um valor alto em várias compras menores.
      rule: 'VELOCITY_AMOUNT',
      points: 50,
      observed: facts.totalInWindowCents,
      limit: limits.maxTotalInWindowCents,
    },
  ];
  const reasons = rules.filter((rule) => rule.observed > rule.limit);
  const total = reasons.reduce((sum, reason) => sum + reason.points, 0);
  const score = Math.min(total, MAX_SCORE);
  return { status: score >= FLAG_THRESHOLD ? 'FLAGGED' : 'APPROVED', score, reasons };
}
