import type { ReviewQueue } from './api';
import { useLocale } from './language';

export function Summary({ summary }: { summary: ReviewQueue['summary'] | undefined }) {
  const { t, f } = useLocale();
  const { money } = f;
  const labels = t.review.summary;
  const [main, ...others] = summary?.amounts ?? [];
  return (
    <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Tile label={labels.inQueue} value={summary && f.number(summary.count)} />
      <Tile
        label={labels.amount}
        value={summary && money(main?.amountCents ?? 0, main?.currency ?? 'BRL')}
        note={others
          .map(({ currency, amountCents }) => `+ ${money(amountCents, currency)}`)
          .join(' ')}
      />
      <Tile label={labels.multipleRules} value={summary && f.number(summary.multipleRules)} />
      <Tile
        label={labels.longestWait}
        value={
          summary && (summary.oldestCreatedAt ? f.elapsed(summary.oldestCreatedAt) : labels.none)
        }
      />
    </dl>
  );
}

interface TileProps {
  label: string;
  value: string | undefined;
  /** O valor por extenso, quando `value` é uma forma curta dele. */
  title?: string;
  note?: React.ReactNode;
  className?: string;
}

export function Tile({ label, value, title = value, note, className = '' }: TileProps) {
  return (
    <div className={`rounded-xl border border-line bg-surface px-4 py-3 ${className}`}>
      <dt className="text-ink-soft">{label}</dt>
      <dd className="mt-0.5 truncate text-xl font-semibold lg:text-2xl" title={title}>
        {value ?? '—'}
      </dd>
      {note && <dd className="text-xs text-ink-soft">{note}</dd>}
    </div>
  );
}
