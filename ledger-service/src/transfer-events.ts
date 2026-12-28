import {
  type EventEnvelope,
  type EventTransaction,
  isUuid,
  type OutboxEvent,
  parseTransactionReference,
  PermanentError,
  type Shard,
  TOPICS,
  transactionEvent,
  type TransactionReference,
} from '@payments/shared';

/**
 * Conversa entre os ledgers de duas divisões, pelo tópico de transferências de cada uma:
 *
 *   TRANSFER_SENT       origem → destino   o dinheiro saiu da conta de origem
 *   TRANSFER_SETTLED    destino → origem   entrou na conta de destino
 *   TRANSFER_RETURNED   destino → origem   a conta não pode receber: devolver a quem enviou
 */
export type TransferEventType = 'TRANSFER_SENT' | 'TRANSFER_SETTLED' | 'TRANSFER_RETURNED';
const EVENT_TYPES: readonly string[] = [
  'TRANSFER_SENT',
  'TRANSFER_SETTLED',
  'TRANSFER_RETURNED',
] satisfies TransferEventType[];

/** Dados de quem enviou, para o extrato do outro lado. */
export interface Payer {
  external_ref: string;
  type: string;
  status: string;
}

export interface Transfer extends TransactionReference {
  eventType: TransferEventType;
  traceId: string | null;
  payload: Record<string, unknown>;
}

/** O dinheiro que chega, com tudo o que esta divisão precisa saber dele. */
export interface IncomingTransfer extends TransactionReference {
  traceId: string | null;
  transaction: EventTransaction & { counterparty_id: string };
  originalTransactionId: string | null;
  payer: Payer;
}

export interface OutgoingTransfer {
  transaction: EventTransaction & { counterparty_id: string };
  originalTransactionId: string | null;
  payer: Payer;
  traceId: string | null;
}

/** A chave é a conta de destino: na outra divisão, tudo o que é dela segue em ordem. */
export function transferSent(shard: Shard, transfer: OutgoingTransfer): OutboxEvent {
  const { transaction, originalTransactionId, payer, traceId } = transfer;
  const destination = transaction.counterparty_id;
  return {
    ...transactionEvent(TOPICS.transfers, 'TRANSFER_SENT', transaction, traceId, {
      original_transaction_id: originalTransactionId,
      payer,
    }),
    messageKey: destination,
    destinationShard: shard.shardOf(destination),
  };
}

/** A resposta volta com a conta de origem como chave, a mesma de um estorno que venha depois. */
export function transferAnswer(
  shard: Shard,
  { transaction, traceId }: IncomingTransfer,
  refusal: string | null,
): OutboxEvent {
  return {
    ...transactionEvent(
      TOPICS.transfers,
      refusal ? 'TRANSFER_RETURNED' : 'TRANSFER_SETTLED',
      transaction,
      traceId,
      refusal ? { reason: refusal } : {},
    ),
    destinationShard: shard.shardOf(transaction.account_id),
  };
}

export function parseTransfer(event: EventEnvelope): Transfer {
  if (!EVENT_TYPES.includes(event.event_type)) {
    throw new PermanentError('Tipo ou versão de evento não suportado');
  }
  return {
    ...parseTransactionReference(event, event.event_type),
    eventType: event.event_type as TransferEventType,
    traceId: event.trace_id,
    payload: event.payload,
  };
}

/**
 * Aqui os valores vêm do evento, e não do banco: a transação está em outra divisão. Por isso cada
 * campo é conferido antes de virar dinheiro na conta de alguém.
 */
export function parseIncoming({
  transactionId,
  createdAt,
  traceId,
  payload,
}: Transfer): IncomingTransfer {
  const { type, account_id, counterparty_id, amount_cents, currency } = payload;
  const { original_transaction_id: original, payer } = payload;
  if (type !== 'PURCHASE' && type !== 'PIX' && type !== 'REFUND') throw invalid('type');
  if (!isUuid(account_id)) throw invalid('account_id');
  if (!isUuid(counterparty_id)) throw invalid('counterparty_id');
  if (!Number.isSafeInteger(amount_cents) || (amount_cents as number) <= 0) {
    throw invalid('amount_cents');
  }
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) throw invalid('currency');
  if (type === 'REFUND' ? !isUuid(original) : original !== null) {
    throw invalid('original_transaction_id');
  }
  if (!isPayer(payer)) throw invalid('payer');

  return {
    transactionId,
    createdAt,
    traceId,
    originalTransactionId: original as string | null,
    payer,
    transaction: {
      id: transactionId,
      type,
      account_id,
      counterparty_id,
      amount_cents: String(amount_cents),
      currency,
      created_at: createdAt,
    },
  };
}

function isPayer(value: unknown): value is Payer {
  const payer = value as Payer | null;
  return (
    typeof payer === 'object' &&
    payer !== null &&
    [payer.external_ref, payer.type, payer.status].every((field) => typeof field === 'string')
  );
}

function invalid(field: string): PermanentError {
  return new PermanentError(`payload.${field} inválido`);
}
