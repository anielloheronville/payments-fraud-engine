import type pg from 'pg';
import type { Progress } from './environment.ts';

export interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

/** O que a simulação gravou, para comparar com o que os serviços fizeram. */
export interface Expected {
  /** Início da simulação: os depósitos iniciais são anteriores e não passaram pelo Kafka. */
  since: Date;
  /** Compras e Pix, que passam pela análise de risco. */
  evaluated: number;
  /** Depósitos e estornos, que já nascem aprovados. */
  approvedOnArrival: number;
}

/** Junta as conferências das divisões, uma linha para cada, com o resultado de todas. */
export function mergeChecks(shards: Check[][]): Check[] {
  return shards[0]!.map(({ name }, index) => {
    const same = shards.map((checks) => checks[index]!);
    return {
      name,
      passed: same.every(({ passed }) => passed),
      detail: same.map(({ detail }) => detail).join(' | '),
    };
  });
}

/** Junta as tabelas das divisões, somando as linhas que têm os mesmos nomes em `keys`. */
export function mergeRows<T extends object>(shards: T[][], ...keys: (keyof T)[]): T[] {
  const merged = new Map<string, T>();
  for (const row of shards.flat()) {
    const id = keys.map((key) => row[key]).join('|');
    const total = merged.get(id);
    if (!total) {
      merged.set(id, { ...row });
      continue;
    }
    for (const field of Object.keys(row) as (keyof T)[]) {
      if (keys.includes(field)) continue;
      const sum = Number(total[field]) + Number(row[field]);
      total[field] = (Math.round(sum * 100) / 100) as T[keyof T];
    }
  }
  return [...merged.values()];
}

export function equal(name: string, actual: unknown, expected: unknown): Check {
  return {
    name,
    passed: Number(actual) === Number(expected),
    detail: `${format(actual)} de ${format(expected)}`,
  };
}

/**
 * Confere o resultado sem confiar nos serviços: refaz as regras de risco em SQL, de outra forma
 * (funções de janela sobre a base inteira), e compara com cada decisão gravada; e confere a
 * contabilidade do ledger, transação por transação e no total.
 */
export async function verify(
  db: pg.Client,
  { since, evaluated, approvedOnArrival }: Expected,
  published: Progress,
): Promise<Check[]> {
  const one = async (sql: string, params: unknown[] = []) =>
    (await db.query<Record<string, string>>(sql, params)).rows[0]!;
  const checks: Check[] = [];
  const expectEqual = (name: string, actual: unknown, expected: unknown) =>
    checks.push(equal(name, actual, expected));
  const decided = evaluated + approvedOnArrival;

  const events = await one(
    `SELECT COUNT(*) FILTER (WHERE event_type = 'TRANSACTION_CREATED') AS created,
            COUNT(*) FILTER (WHERE event_type IN ('TRANSACTION_APPROVED', 'TRANSACTION_FLAGGED')) AS decided,
            COUNT(*) FILTER (WHERE published_at IS NULL) AS pending
       FROM outbox_events`,
  );
  expectEqual('Operações gravadas no outbox', events.created, evaluated);
  expectEqual('Eventos de criação no Kafka', published.created, evaluated);
  expectEqual('Eventos de decisão no Kafka', published.decided, decided);
  expectEqual('Decisões gravadas no outbox', events.decided, decided);
  expectEqual('Eventos presos no outbox', events.pending, 0);
  expectEqual('Mensagens na DLQ', published.deadLetters, 0);

  const audit = await one(
    `SELECT COUNT(*) AS transactions, COALESCE(MAX(n), 0) AS max_decisions
       FROM (SELECT entity_id, COUNT(*) AS n FROM audit_logs
              WHERE action = 'RISK_ASSESSED' GROUP BY entity_id) d`,
  );
  expectEqual('Transações com decisão auditada', audit.transactions, evaluated);
  expectEqual('Máximo de decisões por transação', audit.max_decisions, 1);

  const rules = await one(
    `SELECT COUNT(*) FILTER (WHERE status = 'PENDING') AS undecided,
            COUNT(*) FILTER (WHERE status <> expected) AS wrong
       FROM (SELECT CASE WHEN status IN ('SETTLED', 'REFUNDED', 'IN_TRANSIT', 'RETURNED')
                         THEN 'APPROVED' ELSE status END AS status,
                    CASE WHEN amount_cents > 500000
                           OR COUNT(*) OVER w > 5
                           OR SUM(amount_cents) OVER w > 1000000
                         THEN 'FLAGGED' ELSE 'APPROVED' END AS expected
               FROM transactions
              WHERE type IN ('PURCHASE', 'PIX') AND NOT is_copy
             -- As datas têm precisão de milissegundos: isto equivale a "mais que t - 5 minutos".
             WINDOW w AS (PARTITION BY account_id ORDER BY created_at
                          RANGE BETWEEN INTERVAL '299.999 seconds' PRECEDING AND CURRENT ROW)) t`,
  );
  expectEqual('Transações sem decisão', rules.undecided, 0);
  expectEqual('Decisões diferentes da conferência em SQL', rules.wrong, 0);

  // Uma transação só pode estar no ledger se foi aprovada, com os dois lados iguais ao seu valor e
  // um único débito; no estorno de uma compra são dois, o da loja e o da tarifa devolvida. Entre
  // divisões, a transação e a sua cópia têm cada uma o seu lançamento completo, e a tarifa só
  // existe do lado da loja.
  const ledger = await one(
    `SELECT COUNT(*) FILTER (WHERE t.posted AND t.created_at >= $1 AND NOT t.is_copy) AS settled,
            COUNT(*) FILTER (WHERE t.status = 'APPROVED') AS waiting,
            COUNT(*) FILTER (WHERE t.posted IS DISTINCT FROM (
                                     (l.debits = 1 OR t.type = 'REFUND' AND l.debits = 2)
                                     AND l.debit = t.amount_cents AND l.credit = t.amount_cents)
                               AND (t.posted OR l.transaction_id IS NOT NULL)) AS wrong,
            COALESCE(SUM(ROUND(t.amount_cents * 0.0299))
                       FILTER (WHERE t.status = 'SETTLED' AND t.type = 'PURCHASE' AND t.is_shop_local), 0) AS fees
       FROM (SELECT t.*, t.status IN ('SETTLED', 'REFUNDED') AS posted, a.is_local AS is_shop_local
               FROM transactions t LEFT JOIN accounts a ON a.id = t.counterparty_id) t
       FULL JOIN (SELECT transaction_id,
                         COUNT(*) FILTER (WHERE entry_type = 'DEBIT') AS debits,
                         SUM(amount_cents) FILTER (WHERE entry_type = 'DEBIT') AS debit,
                         SUM(amount_cents) FILTER (WHERE entry_type = 'CREDIT') AS credit
                    FROM ledger_entries GROUP BY transaction_id) l ON l.transaction_id = t.id`,
    [since],
  );
  expectEqual('Operações aprovadas lançadas no ledger', ledger.settled, published.approved);
  expectEqual('Operações aprovadas sem lançamento', ledger.waiting, 0);
  expectEqual('Lançamentos errados, a mais ou a menos', ledger.wrong, 0);

  const totals = await one(
    `SELECT SUM(l.amount_cents) FILTER (WHERE l.entry_type = 'DEBIT') AS debit,
            SUM(l.amount_cents) FILTER (WHERE l.entry_type = 'CREDIT') AS credit,
            COALESCE(SUM(CASE l.entry_type WHEN 'CREDIT' THEN l.amount_cents ELSE -l.amount_cents END)
                       FILTER (WHERE a.account_type = 'PLATFORM_FEE'), 0) AS fees
       FROM ledger_entries l JOIN accounts a ON a.id = l.account_id`,
  );
  expectEqual('Total de créditos igual ao de débitos (centavos)', totals.credit, totals.debit);
  expectEqual('Tarifas conferidas em SQL (centavos)', totals.fees, ledger.fees);

  // O saldo pronto de cada conta contra a soma do ledger e das transações ainda em análise.
  const saved = await one(
    `SELECT COUNT(*) AS accounts,
            COUNT(*) FILTER (WHERE b.available_cents + b.held_cents = COALESCE(l.balance, 0)) AS matching,
            COUNT(*) FILTER (WHERE b.held_cents = COALESCE(t.held, 0)) AS holding
       FROM account_balances b
       LEFT JOIN (SELECT account_id, SUM(CASE entry_type WHEN 'CREDIT' THEN amount_cents
                                                         ELSE -amount_cents END) AS balance
                    FROM ledger_entries GROUP BY 1) l USING (account_id)
       LEFT JOIN (SELECT account_id, SUM(amount_cents) AS held
                    FROM transactions WHERE status = 'FLAGGED' GROUP BY 1) t USING (account_id)`,
  );
  expectEqual('Contas com saldo igual ao do ledger', saved.matching, saved.accounts);
  expectEqual('Contas com a reserva certa', saved.holding, saved.accounts);
  return checks;
}

export type SummaryRow = Record<string, string | number>;

/** Movimento por tipo de conta. */
export async function summarizeLedger(db: pg.Client): Promise<SummaryRow[]> {
  const { rows } = await db.query<SummaryRow>(
    `SELECT a.account_type AS conta, COUNT(*)::int AS "lançamentos",
            (COALESCE(SUM(l.amount_cents) FILTER (WHERE l.entry_type = 'DEBIT'), 0) / 100.0)::float8 AS "débitos em R$",
            (COALESCE(SUM(l.amount_cents) FILTER (WHERE l.entry_type = 'CREDIT'), 0) / 100.0)::float8 AS "créditos em R$"
       FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
      GROUP BY 1 ORDER BY 1`,
  );
  return rows;
}

/** Quantas compras e Pix foram aprovados ou marcados, e por quais regras. */
export async function summarizeDecisions(db: pg.Client, since: Date): Promise<SummaryRow[]> {
  const { rows } = await db.query<SummaryRow>(
    `SELECT status AS "situação",
            COALESCE(NULLIF((SELECT string_agg(r->>'rule', ' + ')
                               FROM jsonb_array_elements(risk_reasons) r), ''), '-') AS regras,
            COUNT(*)::int AS "transações",
            ROUND(SUM(amount_cents) / 100.0)::float8 AS "total em R$"
       FROM transactions
      WHERE type IN ('PURCHASE', 'PIX') AND created_at >= $1 AND NOT is_copy
      GROUP BY 1, 2 ORDER BY 3 DESC`,
    [since],
  );
  return rows;
}

/** Mostra as conferências e devolve se todas passaram. */
export function printChecks(checks: Check[]): boolean {
  for (const { name, passed, detail } of checks) {
    console.log(`${passed ? 'OK   ' : 'FALHA'} ${name}: ${detail}`);
  }
  return checks.every((check) => check.passed);
}

export function format(value: unknown): string {
  return Number(value).toLocaleString('pt-BR');
}
