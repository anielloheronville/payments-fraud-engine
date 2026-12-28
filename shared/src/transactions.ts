import type { OutboxEvent } from './outbox.js';

export type TransactionType = 'PURCHASE' | 'PIX' | 'DEPOSIT' | 'REFUND';

/** As colunas de uma transação que vão em todos os seus eventos. */
export interface EventTransaction {
  id: string;
  type: TransactionType;
  account_id: string;
  counterparty_id: string | null;
  amount_cents: string; // o driver devolve BIGINT como texto
  currency: string;
  created_at: Date;
}

export function transactionEvent(
  topic: string,
  eventType: string,
  transaction: EventTransaction,
  traceId: string | null,
  details: Record<string, unknown>,
): OutboxEvent {
  return {
    topic,
    messageKey: transaction.account_id, // mantém em ordem os eventos de uma mesma conta
    eventType,
    eventVersion: '1.1',
    traceId,
    payload: {
      transaction_id: transaction.id,
      type: transaction.type,
      account_id: transaction.account_id,
      counterparty_id: transaction.counterparty_id,
      // Nome da versão 1.0, mantido para quem ainda o lê.
      ...(transaction.type === 'PURCHASE' && { merchant_id: transaction.counterparty_id }),
      amount_cents: Number(transaction.amount_cents),
      currency: transaction.currency,
      created_at: transaction.created_at.toISOString(),
      ...details,
    },
  };
}
