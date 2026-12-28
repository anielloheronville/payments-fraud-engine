import { TOPICS } from './events.js';
import type { OutboxEvent } from './outbox.js';
import { type EventTransaction, transactionEvent } from './transactions.js';

export const RISK_RULES = ['HIGH_AMOUNT', 'VELOCITY_COUNT', 'VELOCITY_AMOUNT'] as const;
export type RiskRule = (typeof RISK_RULES)[number];

/** Uma regra violada: o que foi observado e o limite que valia no momento da avaliação. */
export interface RiskReason {
  rule: RiskRule;
  points: number;
  observed: number;
  limit: number;
}

const TOPIC_BY_STATUS = {
  APPROVED: TOPICS.approved,
  FLAGGED: TOPICS.flagged,
  REJECTED: TOPICS.rejected,
} as const;

export interface RiskDecision {
  transaction: EventTransaction;
  status: keyof typeof TOPIC_BY_STATUS;
  /** Nulo quando a operação não passa pela avaliação de risco, como em um depósito. */
  score: number | null;
  reasons: RiskReason[];
  decidedBy: string;
  traceId: string | null;
}

/** O evento é o mesmo se quem decidiu foi o Fraud Engine ou um analista: só muda o decided_by. */
export function riskDecisionEvent(decision: RiskDecision): OutboxEvent {
  const { transaction, status, traceId } = decision;
  // Sem token nem dados do cartão: quem consome a decisão não precisa deles.
  return transactionEvent(TOPIC_BY_STATUS[status], `TRANSACTION_${status}`, transaction, traceId, {
    risk_score: decision.score,
    risk_reasons: decision.reasons,
    decided_by: decision.decidedBy,
  });
}

/** Quantas transações a fila de revisão mostra por vez. O gateway junta filas deste tamanho. */
export const REVIEW_QUEUE_LIMIT = 50;
