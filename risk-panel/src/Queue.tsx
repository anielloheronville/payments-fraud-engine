import type { QueueSort, ReviewQueue, RiskRule } from './api';
import { elapsed, money, RULES, TRANSACTION_TYPE } from './format';
import { Score } from './Score';

interface Props {
  queue: ReviewQueue | undefined;
  failed: boolean;
  sort: QueueSort;
  rule: RiskRule | null;
  selectedId: string | null;
  onSort: (sort: QueueSort) => void;
  onRule: (rule: RiskRule | null) => void;
  onSelect: (id: string) => void;
  className: string;
}

export function Queue(props: Props) {
  const { queue, failed, sort, rule, selectedId, onSort, onRule, onSelect, className } = props;
  const total = queue ? (rule ? queue.summary.countByRule[rule] : queue.summary.count) : 0;

  return (
    <section
      aria-label="Fila de transações suspeitas"
      className={`flex min-h-0 flex-col rounded-xl border border-line bg-surface ${className}`}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
        <Filter active={rule === null} onClick={() => onRule(null)}>
          Todas
        </Filter>
        {(Object.keys(RULES) as RiskRule[]).map((name) => (
          <Filter key={name} active={rule === name} onClick={() => onRule(name)}>
            {RULES[name].label}{' '}
            <span className="tabular-nums">
              {queue?.summary.countByRule[name].toLocaleString('pt-BR')}
            </span>
          </Filter>
        ))}
        <label className="ml-auto flex items-center gap-2 text-ink-soft">
          Ordem
          <select
            value={sort}
            onChange={(event) => onSort(event.target.value as QueueSort)}
            className="rounded-lg border border-line bg-surface px-2 py-1 text-ink"
          >
            <option value="risk">Maior risco</option>
            <option value="oldest">Maior espera</option>
          </select>
        </label>
      </div>

      {!!queue?.unavailableShards?.length && (
        <p role="alert" className="border-b border-line px-3 py-2">
          <span className="text-critical">▲</span> Fila incompleta: uma parte do banco está fora do
          ar. As transações dela aparecem quando ela voltar.
        </p>
      )}
      {!queue && (
        <p className="p-6 text-center text-ink-soft">
          {failed ? 'Não foi possível carregar a fila.' : 'Carregando a fila…'}
        </p>
      )}
      {queue?.items.length === 0 && (
        <p className="p-6 text-center text-ink-soft">
          {rule || queue.unavailableShards?.length
            ? 'Nenhuma transação para mostrar.'
            : 'Fila vazia: nenhuma transação suspeita.'}
        </p>
      )}

      <ul className="min-h-0 flex-1 divide-y divide-line overflow-y-auto">
        {queue?.items.map((item) => (
          <li key={item.id}>
            <button
              onClick={() => onSelect(item.id)}
              aria-current={item.id === selectedId}
              className="flex w-full items-center gap-4 border-l-4 border-transparent px-3 py-2.5 text-left -outline-offset-2 hover:bg-page aria-[current=true]:border-accent aria-[current=true]:bg-accent-wash"
            >
              <Score score={item.riskScore} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{item.account}</span>
                <span className="block truncate text-ink-soft">
                  {TRANSACTION_TYPE[item.type]}:{' '}
                  {item.riskReasons
                    .map((reason) => RULES[reason.rule].label.toLowerCase())
                    .join(', ')}
                </span>
              </span>
              <span className="text-right">
                <span className="block font-medium tabular-nums">
                  {money(item.amountCents, item.currency)}
                </span>
                <span className="block text-ink-soft">há {elapsed(item.createdAt)}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>

      {queue && total > queue.items.length && (
        <p className="border-t border-line px-3 py-2 text-ink-soft">
          Mostrando {queue.items.length} de {total.toLocaleString('pt-BR')}. As próximas aparecem
          conforme a fila anda.
        </p>
      )}
    </section>
  );
}

function Filter(props: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      aria-pressed={props.active}
      onClick={props.onClick}
      className="rounded-full border border-line px-3 py-1 aria-pressed:border-accent aria-pressed:bg-accent-wash aria-pressed:font-medium"
    >
      {props.children}
    </button>
  );
}
