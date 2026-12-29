import { useLocale } from './language';
import { LanguageSwitch } from './LanguageSwitch';
import { type Route, ROUTES } from './route';

interface Props {
  route: Route;
  analyst: string;
  /** Por que a última atualização falhou; `updatedAt` é a hora dos dados que estão na tela. */
  problem?: string;
  updatedAt: number;
  notice?: string;
  onSignOut: () => void;
}

export function Header({ route, analyst, problem, updatedAt, notice, onSignOut }: Props) {
  const { t } = useLocale();
  const { titles } = t.header;
  return (
    <header className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <h1 className="sr-only">{titles[route]}</h1>
      <nav
        aria-label={t.header.screens}
        className="flex gap-1 rounded-lg border border-line bg-surface p-1"
      >
        {(['live', 'review'] as const).map((name) => (
          <a
            key={name}
            href={ROUTES[name]}
            aria-current={name === route ? 'page' : undefined}
            className="rounded-md px-3 py-1.5 text-ink-soft aria-[current=page]:bg-accent-wash aria-[current=page]:font-semibold aria-[current=page]:text-ink"
          >
            {titles[name]}
          </a>
        ))}
      </nav>
      <Updated problem={problem} updatedAt={updatedAt} />
      <p role="status" className="font-medium">
        {notice && `✓ ${notice}`}
      </p>
      <div className="ml-auto flex items-center gap-3">
        <span className="text-ink-soft max-sm:hidden">{analyst}</span>
        <LanguageSwitch />
        <button onClick={onSignOut} className="rounded-lg border border-line px-3 py-1.5">
          {t.header.signOut}
        </button>
      </div>
    </header>
  );
}

function Updated({ problem, updatedAt }: { problem?: string; updatedAt: number }) {
  const { t, f } = useLocale();
  const time = updatedAt > 0 ? f.clock(updatedAt) : null;
  if (problem) {
    return (
      <p role="alert" className="font-medium">
        <span className="text-critical">▲</span> {problem}
        {time && t.header.dataFrom(time)}
      </p>
    );
  }
  return (
    <p className="text-ink-soft">
      <span className="text-good">●</span> {time ? t.header.updated(time) : t.loading}
    </p>
  );
}
