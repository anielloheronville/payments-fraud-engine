import type { LiveSnapshot } from '@payments/shared/alerts';

export type RiskRule = 'HIGH_AMOUNT' | 'VELOCITY_COUNT' | 'VELOCITY_AMOUNT';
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
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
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
    if (!response.ok) throw new ApiError(response.status, await errorMessage(response));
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
async function errorMessage(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as { message?: string | string[] } | null;
  if (Array.isArray(body?.message)) return body.message.join('; ');
  return body?.message ?? 'A API não respondeu. Tente de novo em instantes.';
}
