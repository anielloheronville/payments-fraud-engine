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
  type ReviewItem,
  type ReviewQueue,
  type RiskRule,
} from './api';
import type { Session } from './App';
import { Header } from './Header';
import { useLocale, useTitle } from './language';
import { Live } from './Live';
import { Queue } from './Queue';
import { Review } from './Review';
import { useRoute } from './route';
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

interface WorkspaceProps {
  api: Api;
  analyst: string;
  onSignOut: () => void;
}

function Workspace(props: WorkspaceProps) {
  return useRoute() === 'live' ? <Live {...props} /> : <ReviewDesk {...props} />;
}

/** A decisão que acabou de ser tomada, para o aviso do cabeçalho. */
interface Decided {
  approved: boolean;
  item: ReviewItem | undefined;
}

function ReviewDesk({ api, analyst, onSignOut }: WorkspaceProps) {
  const { t, f } = useLocale();
  useTitle(t.header.titles.review);
  const client = useQueryClient();
  const [sort, setSort] = useState<QueueSort>('risk');
  const [rule, setRule] = useState<RiskRule | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [decided, setDecided] = useState<Decided | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDecided(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [decided]);

  const queue = useQuery({
    queryKey: ['queue', sort, rule],
    queryFn: ({ signal }) => api.queue(sort, rule, signal),
    placeholderData: keepPreviousData, // evita que a lista pisque ao trocar o filtro
  });
  const items = queue.data?.items ?? [];

  /** Tira a transação decidida da lista e abre a próxima, para o analista seguir a fila. */
  async function handleDecided(id: string, status: string) {
    const index = items.findIndex((item) => item.id === id);
    const next = items[index + 1] ?? items[index - 1];
    setDecided({ approved: status === 'APPROVED', item: items[index] });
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
      <Header
        route="review"
        analyst={analyst}
        problem={queue.isError ? t.noConnection : undefined}
        updatedAt={queue.dataUpdatedAt}
        notice={
          decided
            ? t.review.decided(
                decided.approved,
                decided.item ? f.money(decided.item.amountCents, decided.item.currency) : null,
              )
            : undefined
        }
        onSignOut={onSignOut}
      />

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
            {items.length > 0 ? t.review.choose : t.review.nothing}
          </div>
        )}
      </main>
    </div>
  );
}
