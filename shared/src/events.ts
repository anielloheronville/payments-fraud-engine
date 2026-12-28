export const TOPICS = {
  created: 'payments.transactions.created.v1',
  approved: 'payments.transactions.approved.v1',
  flagged: 'payments.transactions.flagged.v1',
  rejected: 'payments.transactions.rejected.v1',
  deadLetter: 'payments.transactions.dlq.v1',
  /** Dinheiro que vai de uma divisão do banco para outra, e a resposta de quem recebeu. */
  transfers: 'payments.transfers.v1',
} as const;

/** Grupo de consumo de cada serviço. Quem mede as filas precisa dos mesmos nomes. */
export const CONSUMER_GROUPS = {
  fraud: 'fraud-engine',
  ledger: 'ledger-service',
  transfers: 'ledger-transfers',
} as const;

/** Formato único de todos os eventos do sistema. */
export interface EventEnvelope {
  event_id: string;
  event_type: string;
  event_version: string;
  trace_id: string | null;
  occurred_at: string;
  payload: Record<string, unknown>;
}

/** Erro que nenhuma nova tentativa resolve: a mensagem vai direto para a DLQ. */
export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentError';
  }
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** Os erros citam só o nome do campo: a mensagem vai para logs e para a DLQ, o valor não. */
export function parseEnvelope(value: Buffer | string | null | undefined): EventEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(value));
  } catch {
    throw new PermanentError('A mensagem não é um JSON válido');
  }

  const event = parsed as EventEnvelope | null;
  if (typeof event !== 'object' || event === null) {
    throw new PermanentError('A mensagem não é um evento');
  }
  if (!isUuid(event.event_id)) throw new PermanentError('event_id ausente ou inválido');
  if (typeof event.event_type !== 'string') throw new PermanentError('event_type ausente');
  if (typeof event.event_version !== 'string') throw new PermanentError('event_version ausente');
  if (typeof event.payload !== 'object' || event.payload === null) {
    throw new PermanentError('payload ausente');
  }
  return event;
}

/** Identifica uma transação. O created_at leva a busca direto à partição certa da tabela. */
export interface TransactionReference {
  transactionId: string;
  createdAt: Date;
}

/** Confere tipo e versão do evento e extrai a transação a que ele se refere. */
export function parseTransactionReference(
  event: EventEnvelope,
  expectedType: string,
): TransactionReference {
  if (event.event_type !== expectedType || !event.event_version.startsWith('1.')) {
    throw new PermanentError('Tipo ou versão de evento não suportado');
  }
  const { transaction_id: transactionId, created_at: createdAtText } = event.payload;
  if (!isUuid(transactionId)) throw new PermanentError('payload.transaction_id inválido');
  const createdAt = new Date(typeof createdAtText === 'string' ? createdAtText : NaN);
  if (Number.isNaN(createdAt.getTime())) throw new PermanentError('payload.created_at inválido');
  return { transactionId: transactionId.toLowerCase(), createdAt };
}
