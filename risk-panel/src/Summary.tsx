import type { ReviewQueue } from './api';
import { elapsed, money } from './format';

export function Summary({ summary }: { summary: ReviewQueue['summary'] | undefined }) {
  const [main, ...others] = summary?.amounts ?? [];
  return (
    <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Tile label="Na fila" value={summary?.count.toLocaleString('pt-BR')} />
      <Tile
        label="Valor em análise"
        value={summary && money(main?.amountCents ?? 0, main?.currency ?? 'BRL')}
        note={others.map(({ currency, amountCents }) => money(amountCents, currency)).join(' + ')}
      />
      <Tile
        label="Violam mais de uma regra"
        value={summary?.multipleRules.toLocaleString('pt-BR')}
      />
      <Tile
        label="Maior espera"
        value={summary && (summary.oldestCreatedAt ? elapsed(summary.oldestCreatedAt) : 'Nenhuma')}
      />
    </dl>
  );
}

function Tile({ label, value, note }: { label: string; value: string | undefined; note?: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface px-4 py-3">
      <dt className="text-ink-soft">{label}</dt>
      <dd className="mt-0.5 truncate text-xl font-semibold lg:text-2xl" title={value}>
        {value ?? '—'}
      </dd>
      {note && <dd className="text-xs text-ink-soft">+ {note}</dd>}
    </div>
  );
}
