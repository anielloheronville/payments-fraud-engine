import {
  keepPreviousData,
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import {
  type Api,
  ApiError,
  createApi,
  type QueueSort,
  type ReviewQueue,
  type RiskRule,
} from './api';
import type { Session } from './App';
import { money } from './format';
import { Queue } from './Queue';
import { Review } from './Review';
import { Summary } from './Summary';

const REFRESH_MS = 3_000;
const NOTICE_MS = 6_000;

interface Props {
  session: Session;
  onSignOut: (wasRejected: boolean) => void;
}

/** Cada sessão tem o próprio cache: ao sair, os dados vistos pelo analista são descartados. */
export function Dashboard({ session, onSignOut }: Props) {
  const [client] = useState(() => {
    const onError = (error: Error) => {
      if (error instanceof ApiError && error.status === 401) onSignOut(true);
    };
    return new QueryClient({
      queryCache: new QueryCache({ onError }),
      mutationCache: new MutationCache({ onError }),
      defaultOptions: {
        queries: {
          refetchInterval: REFRESH_MS,
          // Erro 4xx não muda ao repetir; os demais já são repetidos na próxima atualização.
          retry: false,
        },
      },
    });
  });
  const api = useMemo(() => createApi(session.token), [session.token]);

  return (
    <QueryClientProvider client={client}>
      <Workspace api={api} analyst={session.name} onSignOut={() => onSignOut(false)} />
    </QueryClientProvider>
  );
}

function Workspace(props: { api: Api; analyst: string; onSignOut: () => void }) {
  const { api, analyst, onSignOut } = props;
  const client = useQueryClient();
  const [sort, setSort] = useState<QueueSort>('risk');
  const [rule, setRule] = useState<RiskRule | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const timer = setTimeout(() => setNotice(''), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  const queue = useQuery({
    queryKey: ['queue', sort, rule],
    queryFn: ({ signal }) => api.queue(sort, rule, signal),
    placeholderData: keepPreviousData, // evita que a lista pisque ao trocar o filtro
  });
  const items = queue.data?.items ?? [];

  /** Tira a transação decidida da lista e abre a próxima, para o analista seguir a fila. */
  async function handleDecided(id: string, status: string) {
    const index = items.findIndex((item) => item.id === id);
    const decided = items[index];
    const next = items[index + 1] ?? items[index - 1];
    const label = status === 'APPROVED' ? 'aprovado' : 'rejeitado';
    setNotice(
      decided
        ? `Pagamento de ${money(decided.amountCents, decided.currency)} ${label}.`
        : `Pagamento ${label}.`,
    );
    setSelectedId(next && next.id !== id ? next.id : null);

    // Uma atualização já em curso traria de volta a transação que acabou de sair.
    await client.cancelQueries({ queryKey: ['queue'] });
    client.setQueriesData<ReviewQueue>(
      { queryKey: ['queue'] },
      (old) => old && { ...old, items: old.items.filter((item) => item.id !== id) },
    );
    await client.invalidateQueries({ queryKey: ['queue'] });
  }

  return (
    <div className="flex min-h-dvh flex-col gap-4 p-4 lg:h-dvh">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <h1 className="text-lg font-semibold">Revisão de risco</h1>
        <LiveStatus failed={queue.isError} updatedAt={queue.dataUpdatedAt} />
        <p role="status" className="font-medium">
          {notice && `✓ ${notice}`}
        </p>
        <div className="ml-auto flex items-center gap-3">
          <span className="text-ink-soft">{analyst}</span>
          <button onClick={onSignOut} className="rounded-lg border border-line px-3 py-1.5">
            Sair
          </button>
        </div>
      </header>

      <Summary summary={queue.data?.summary} />

      <main className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
        <Queue
          queue={queue.data}
          failed={queue.isError}
          sort={sort}
          rule={rule}
          selectedId={selectedId}
          onSort={setSort}
          onRule={setRule}
          onSelect={setSelectedId}
          className={selectedId ? 'max-lg:hidden' : ''}
        />
        {selectedId ? (
          <Review
            key={selectedId}
            id={selectedId}
            api={api}
            onDecided={handleDecided}
            onBack={() => setSelectedId(null)}
          />
        ) : (
          <div className="hidden place-items-center rounded-xl border border-dashed border-line text-ink-soft lg:grid">
            {items.length > 0
              ? 'Escolha uma transação da fila para analisar.'
              : 'Nada para analisar agora.'}
          </div>
        )}
      </main>
    </div>
  );
}

function LiveStatus({ failed, updatedAt }: { failed: boolean; updatedAt: number }) {
  const time = updatedAt > 0 ? new Date(updatedAt).toLocaleTimeString('pt-BR') : null;
  if (failed) {
    return (
      <p role="alert" className="font-medium">
        <span className="text-critical">▲</span> Sem conexão com a API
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
