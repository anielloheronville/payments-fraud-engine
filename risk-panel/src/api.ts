import type { LiveSnapshot } from '@payments/shared/alerts';
import type { Texts } from './texts';

/** Na ordem em que aparecem nos filtros da fila. */
export const RISK_RULES = ['HIGH_AMOUNT', 'VELOCITY_COUNT', 'VELOCITY_AMOUNT'] as const;
export type RiskRule = (typeof RISK_RULES)[number];
/** As regras cujo limite é um valor em dinheiro, e não uma quantidade de transações. */
export const MONEY_RULES: ReadonlySet<RiskRule> = new Set(['HIGH_AMOUNT', 'VELOCITY_AMOUNT']);
export type TransactionType = 'PURCHASE' | 'PIX';
export type QueueSort = 'risk' | 'oldest';
export type Decision = 'APPROVE' | 'REJECT';

export interface RiskReason {
  rule: RiskRule;
  points: number;
  observed: number;
  limit: number;
}

export interface ReviewItem {
  id: string;
  type: TransactionType;
  status: string;
  account: string;
  counterparty: string;
  amountCents: number;
  currency: string;
  cardBrand: string | null;
  cardLast4: string | null;
  riskScore: number;
  riskReasons: RiskReason[];
  createdAt: string;
}

export interface ReviewQueue {
  summary: {
    count: number;
    multipleRules: number;
    oldestCreatedAt: string | null;
    amounts: { currency: string; amountCents: number }[];
    countByRule: Record<RiskRule, number>;
  };
  items: ReviewItem[];
  /** Só com o banco dividido: partes fora do ar, cujas transações não estão na fila. */
  unavailableShards?: number[];
}

export interface ReviewDetail extends ReviewItem {
  accountStatus: string;
  accountSince: string;
  counterpartyStatus: string;
  accountHistory: {
    id: string;
    type: TransactionType;
    counterparty: string;
    amountCents: number;
    currency: string;
    status: string;
    createdAt: string;
  }[];
  decision: { analyst: string; reason: string; decidedAt: string } | null;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** O que a API explicou, em português. Nulo quando quem respondeu não foi ela. */
    readonly fromApi: string | null,
  ) {
    super(fromApi ?? `HTTP ${status}`);
    this.name = 'ApiError';
  }
}

/** O que dizer de uma chamada que falhou, no idioma da tela. */
export function explain(error: unknown, t: Texts): string {
  if (!(error instanceof ApiError)) return t.noConnection;
  return error.fromApi === null ? t.noAnswer : t.refused(error.status, error.fromApi);
}

export type Api = ReturnType<typeof createApi>;

export function createApi(token: string) {
  async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetch(`/v1${path}`, {
      ...init,
      cache: 'no-store',
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    if (!response.ok) throw new ApiError(response.status, await explanation(response));
    return (await response.json()) as T;
  }

  return {
    me: () => call<{ name: string }>('/me'),
    live: (signal: AbortSignal) => call<LiveSnapshot>('/live', { signal }),
    queue: (sort: QueueSort, rule: RiskRule | null, signal: AbortSignal) =>
      call<ReviewQueue>(`/reviews?${new URLSearchParams({ sort, ...(rule && { rule }) })}`, {
        signal,
      }),
    review: (id: string, signal: AbortSignal) => call<ReviewDetail>(`/reviews/${id}`, { signal }),
    decide: (id: string, decision: Decision, reason: string) =>
      call<{ id: string; status: string }>(`/reviews/${id}/decision`, {
        method: 'POST',
        body: JSON.stringify({ decision, reason }),
      }),
  };
}

/** Com a API fora do ar, quem responde é o proxy, e o corpo não é JSON. */
async function explanation(response: Response): Promise<string | null> {
  const body = (await response.json().catch(() => null)) as { message?: string | string[] } | null;
  if (Array.isArray(body?.message)) return body.message.join('; ');
  return body?.message ?? null;
}
