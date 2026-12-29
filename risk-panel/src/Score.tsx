import { useLocale } from './language';

/** Pontuação de 0 a 100. A cor vem sempre com o número e o nome do nível. */
export function Score({ score, wide = false }: { score: number; wide?: boolean }) {
  const { t } = useLocale();
  const critical = score >= 100;
  const color = critical ? 'var(--critical)' : 'var(--serious)';
  return (
    <div className={wide ? 'w-full' : 'w-20'}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-semibold tabular-nums">{score}</span>
        <span className="text-xs text-ink-soft">
          {critical ? t.review.critical : t.review.high}
        </span>
      </div>
      <div
        role="meter"
        aria-label={t.review.riskScore}
        aria-valuenow={score}
        aria-valuemin={0}
        aria-valuemax={100}
        className="mt-1 h-1.5 overflow-hidden rounded-full"
        style={{ backgroundColor: `color-mix(in srgb, ${color} 25%, transparent)` }}
      >
        <div
          className="h-full rounded-full"
          style={{ width: `${score}%`, backgroundColor: color }}
        />
      </div>
    </div>
  );
}
