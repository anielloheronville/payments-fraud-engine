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

const TITLES: Record<Route, string> = { live: 'Ao vivo', review: 'Revisão de risco' };

export function Header({ route, analyst, problem, updatedAt, notice, onSignOut }: Props) {
  return (
    <header className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <h1 className="sr-only">{TITLES[route]}</h1>
      <nav aria-label="Telas" className="flex gap-1 rounded-lg border border-line bg-surface p-1">
        {(['live', 'review'] as const).map((name) => (
          <a
            key={name}
            href={ROUTES[name]}
            aria-current={name === route ? 'page' : undefined}
            className="rounded-md px-3 py-1.5 text-ink-soft aria-[current=page]:bg-accent-wash aria-[current=page]:font-semibold aria-[current=page]:text-ink"
          >
            {TITLES[name]}
          </a>
        ))}
      </nav>
      <Updated problem={problem} updatedAt={updatedAt} />
      <p role="status" className="font-medium">
        {notice && `✓ ${notice}`}
      </p>
      <div className="ml-auto flex items-center gap-3">
        <span className="text-ink-soft max-sm:hidden">{analyst}</span>
        <button onClick={onSignOut} className="rounded-lg border border-line px-3 py-1.5">
          Sair
        </button>
      </div>
    </header>
  );
}

function Updated({ problem, updatedAt }: { problem?: string; updatedAt: number }) {
  const time = updatedAt > 0 ? new Date(updatedAt).toLocaleTimeString('pt-BR') : null;
  if (problem) {
    return (
      <p role="alert" className="font-medium">
        <span className="text-critical">▲</span> {problem}
        {time && `; dados das ${time}`}
      </p>
    );
  }
  return (
    <p className="text-ink-soft">
      <span className="text-good">●</span> {time ? `Atualizado às ${time}` : 'Carregando…'}
    </p>
  );
}
