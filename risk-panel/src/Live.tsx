import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type Alert,
  type AlertEvent,
  type AlertLog,
  type Assessment,
  assess,
  EMPTY_LOG,
  type Level,
  type LiveSnapshot,
  OBJECTIVE,
  PERIODS,
  settledWithin,
  track,
} from '@payments/shared/alerts';
import { announce, enableSignals, testSignal } from './alert-signal';
import { type Api, ApiError } from './api';
import { clock, compact, count, duration, money, percent, shortMoney, shortTime } from './format';
import { Header } from './Header';
import { LiveChart } from './LiveChart';
import { ROUTES } from './route';
import { Tile } from './Summary';

const REFRESH_MS = 2_000;
const PAGE_TITLE = document.title;
/** O registro dura o mesmo que a sessão do analista; a escolha do som fica para a próxima vez. */
const LOG_KEY = 'risk-panel.alert-log';
const SOUND_KEY = 'risk-panel.alert-sound';

/** Sem a API, a tela para de atualizar: quem a acompanha precisa saber que não vê mais nada. */
const API_DOWN: Alert = {
  key: 'api',
  title: 'API sem resposta',
  level: 'critical',
  text: 'O painel não consegue falar com a API. Os números da tela pararam de atualizar.',
};

function savedLog(): AlertLog {
  try {
    const saved = JSON.parse(sessionStorage.getItem(LOG_KEY) ?? 'null') as AlertLog | null;
    return saved?.events ? saved : EMPTY_LOG;
  } catch {
    return EMPTY_LOG;
  }
}

interface Props {
  api: Api;
  analyst: string;
  onSignOut: () => void;
}

export function Live({ api, analyst, onSignOut }: Props) {
  const live = useQuery({
    queryKey: ['live'],
    queryFn: ({ signal }) => api.live(signal),
    refetchInterval: REFRESH_MS,
  });
  const snapshot = live.data;
  const problem = !live.error
    ? undefined
    : live.error instanceof ApiError
      ? live.error.message
      : 'Sem conexão com a API';
  const assessment = useMemo(() => snapshot && assess(snapshot), [snapshot]);

  // Com a API fora, os problemas que já existiam continuam valendo: ninguém viu que acabaram.
  const known = assessment?.alerts;
  const alerts = useMemo(
    () => (live.isError ? [API_DOWN, ...(known ?? [])] : known),
    [live.isError, known],
  );
  const reading = live.isError ? `falha-${live.errorUpdatedAt}` : snapshot?.at;
  const log = useRef<AlertLog>(null);
  log.current ??= savedLog();
  const [events, setEvents] = useState(log.current.events);
  const [sound, setSound] = useState(() => localStorage.getItem(SOUND_KEY) === 'on');
  useEffect(() => {
    if (!alerts || !reading) return;
    const next = track(log.current!, alerts, reading, Date.now());
    if (next.log === log.current) return;
    log.current = next.log;
    sessionStorage.setItem(LOG_KEY, JSON.stringify(next.log));
    if (next.fresh.length === 0) return;
    setEvents(next.log.events);
    if (sound) next.fresh.forEach(announce);
  }, [alerts, reading, sound]);

  // A escolha vale ao reabrir a página, mas o som só volta depois do primeiro toque nela.
  useEffect(() => {
    if (!sound) return;
    const unlock = () => void enableSignals().catch(() => undefined);
    window.addEventListener('pointerdown', unlock, { once: true });
    return () => window.removeEventListener('pointerdown', unlock);
  }, [sound]);
  async function toggleSound() {
    if (!sound) {
      await enableSignals().catch(() => undefined);
      testSignal();
    }
    localStorage.setItem(SOUND_KEY, sound ? 'off' : 'on');
    setSound(!sound);
  }

  // Quem deixou a aba em segundo plano vê o problema no título dela.
  const alerting = alerts !== undefined && alerts.length > 0;
  const headline = live.isError ? API_DOWN.title : assessment?.title;
  useEffect(() => {
    document.title = alerting ? `▲ ${headline} · Ao vivo` : 'Ao vivo';
    return () => {
      document.title = PAGE_TITLE;
    };
  }, [alerting, headline]);

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-6xl flex-col gap-4 p-4">
      <Header
        route="live"
        analyst={analyst}
        problem={problem}
        updatedAt={live.dataUpdatedAt}
        onSignOut={onSignOut}
      />
      {snapshot && assessment ? (
        // Com a atualização falhando, os últimos números continuam na tela, esmaecidos.
        <Board
          snapshot={snapshot}
          assessment={assessment}
          stale={live.isError}
          events={events}
          sound={sound}
          onSound={() => void toggleSound()}
        />
      ) : (
        <p className="p-6 text-center text-ink-soft">
          {live.isError ? 'Não foi possível carregar os números.' : 'Carregando…'}
        </p>
      )}
    </div>
  );
}

interface BoardProps {
  snapshot: LiveSnapshot;
  assessment: Assessment;
  stale: boolean;
  events: AlertEvent[];
  sound: boolean;
  onSound: () => void;
}

function Board({ snapshot, assessment, stale, events, sound, onSound }: BoardProps) {
  const [situation, inView] = useInView();
  const [mark, color] = MARKS[assessment.level];
  const active = assessment.alerts.length;
  return (
    <>
      {/* No celular, quem rolou a tela para baixo continua vendo que há um problema. */}
      {active > 0 && !inView && (
        <button
          onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
          className="sticky top-2 z-10 rounded-lg border border-line bg-surface px-3 py-2 text-left font-medium shadow-md"
        >
          <span className={color}>{mark}</span> {assessment.title}: {active}{' '}
          {active === 1 ? 'alerta' : 'alertas'}. Ver
        </button>
      )}
      <main className={`grid gap-4 lg:grid-cols-3 ${stale ? 'opacity-60' : ''}`}>
        <Situation ref={situation} snapshot={snapshot} assessment={assessment} />
        <AlertHistory events={events} sound={sound} onSound={onSound} />
        <Charts snapshot={snapshot} />
        <Totals snapshot={snapshot} />
        <Queues snapshot={snapshot} assessment={assessment} />
      </main>
    </>
  );
}

/** Diz se o elemento aparece na tela. Antes de medir, considera que sim. */
function useInView(): [(element: HTMLElement | null) => (() => void) | undefined, boolean] {
  const [inView, setInView] = useState(true);
  const ref = useCallback((element: HTMLElement | null) => {
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => setInView(entry!.isIntersecting));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, inView];
}

const MARKS: Record<Level, [mark: string, color: string]> = {
  good: ['●', 'text-good'],
  serious: ['◆', 'text-serious'],
  critical: ['▲', 'text-critical'],
  idle: ['○', 'text-ink-soft'],
};

interface SituationProps {
  ref: React.Ref<HTMLElement>;
  snapshot: LiveSnapshot;
  assessment: Assessment;
}

/** A resposta que vem antes de qualquer número: está no prazo? Se não, o que fazer. */
function Situation({ ref, snapshot, assessment }: SituationProps) {
  const { onTime, alerts, halted } = assessment;
  const { boundsMs } = snapshot.settleTimes;
  const [mark, color] = MARKS[assessment.level];
  const within = (share: number) => {
    const bound = settledWithin(onTime!.times, boundsMs, share);
    return Number.isFinite(bound)
      ? `em até ${shortTime(bound)}`
      : `em mais de ${shortTime(boundsMs.at(-1)!)}`;
  };

  return (
    <section
      ref={ref}
      aria-label="Situação"
      className="rounded-xl border border-line bg-surface p-4 lg:col-start-1 lg:row-start-1"
    >
      <p className="text-base font-semibold">
        <span className={color}>{mark}</span> {assessment.title}
      </p>
      {/* Com tudo parado, o que importa é há quanto tempo: o percentual só conta o que saiu antes. */}
      <p className="mt-3 text-5xl leading-none font-semibold">
        {halted ? duration(halted.seconds) : onTime ? percent(onTime.share) : '—'}
      </p>
      <p className="mt-2">
        {halted
          ? `sem liquidar nenhuma operação, com ${count(halted.waiting)} ${halted.waiting === 1 ? 'evento esperando' : 'eventos esperando'}.`
          : onTime
            ? `das operações ${PERIODS[onTime.period]} foram liquidadas em até ${shortTime(snapshot.targetMs)}.`
            : `Nenhuma operação liquidada nos últimos ${duration(snapshot.windowSeconds)}.`}{' '}
        <span className="text-ink-soft">
          Meta: {percent(OBJECTIVE)}
          {halted && ` em até ${shortTime(snapshot.targetMs)}`}.
        </span>
      </p>
      {onTime && !halted && (
        <p className="mt-1 text-ink-soft">
          Metade {within(0.5)}; 95% {within(0.95)}.
        </p>
      )}

      {alerts.length > 0 && (
        <ul className="mt-4 flex flex-col gap-2 border-t border-line pt-3">
          {alerts.map(({ key, level, text }) => (
            <li key={key} className="flex gap-2">
              <span className={MARKS[level][1]}>{MARKS[level][0]}</span>
              <span>{text}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const EVENT_MARKS: Record<AlertEvent['kind'], (level: Alert['level']) => [string, string]> = {
  opened: (level) => MARKS[level],
  worsened: () => MARKS.critical,
  resolved: () => MARKS.good,
};
const EVENT_PREFIX = { opened: '', worsened: 'Piorou: ', resolved: 'Resolvido: ' };

interface AlertHistoryProps {
  events: AlertEvent[];
  sound: boolean;
  onSound: () => void;
}

/** O que aconteceu enquanto ninguém olhava, e o botão que faz a tela chamar a atenção. */
function AlertHistory({ events, sound, onSound }: AlertHistoryProps) {
  const signals = 'vibrate' in navigator ? 'som e vibração' : 'som';
  return (
    <section
      aria-label="Alertas"
      className="rounded-xl border border-line bg-surface p-4 lg:col-span-2 lg:col-start-2 lg:row-start-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Alertas</h2>
        <button
          aria-pressed={sound}
          onClick={onSound}
          className="rounded-lg border border-line px-3 py-1.5 aria-pressed:bg-accent-wash aria-pressed:font-medium"
        >
          {sound ? `Avisando com ${signals}` : `Avisar com ${signals}`}
        </button>
      </div>
      {events.length === 0 ? (
        <p className="mt-2 text-ink-soft">Nenhum alerta desde que esta tela foi aberta.</p>
      ) : (
        <ol className="mt-2">
          {events.slice(0, 8).map(({ at, kind, key, title, level, text }) => {
            const [mark, color] = EVENT_MARKS[kind](level);
            return (
              <li key={`${at}-${key}-${kind}`} className="flex gap-2 border-t border-line py-2">
                <span className="text-ink-soft tabular-nums">{clock(at)}</span>
                <span className={color}>{mark}</span>
                <span>
                  <strong className="font-semibold">
                    {EVENT_PREFIX[kind]}
                    {title}.
                  </strong>{' '}
                  {text}
                </span>
              </li>
            );
          })}
        </ol>
      )}
      <p className="mt-2 text-xs text-ink-soft">
        Os avisos desta tela tocam com ela aberta. Com o celular bloqueado, quem avisa é o vigia de
        alertas, se estiver ligado.
      </p>
    </section>
  );
}

function useWidth(): [(element: HTMLElement | null) => (() => void) | undefined, number] {
  const [width, setWidth] = useState(0);
  const ref = useCallback((element: HTMLElement | null) => {
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

/** Menor número redondo (1, 2 ou 5 vezes uma potência de 10) que cabe o valor. */
function roundUp(value: number): number {
  if (value <= 1) return 1;
  const unit = 10 ** Math.floor(Math.log10(value));
  return unit * [1, 2, 5, 10].find((step) => step * unit >= value)!;
}

const MOVES: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, PageUp: -12, PageDown: 12 };

function Charts({ snapshot }: { snapshot: LiveSnapshot }) {
  const { series, bucketSeconds } = snapshot;
  const [ref, width] = useWidth();
  const [active, setActive] = useState<number | null>(null);

  // O último intervalo ainda está em andamento: no gráfico, pareceria uma queda.
  const complete = series.settled.length - 1;
  const rates = series.settled.slice(0, complete).map((settled) => settled / bucketSeconds);
  const shares = series.measured
    .slice(0, complete)
    .map((measured, index) => (measured > 0 ? series.onTime[index]! / measured : null));
  const from = Date.parse(series.from);
  const timeOf = (index: number) => from + index * bucketSeconds * 1_000;
  const minute = (index: number) => clock(timeOf(index)).slice(0, 5);

  const shown = Math.min(active ?? complete - 1, complete - 1);
  const share = shares[shown] ?? null;

  function move(event: React.KeyboardEvent) {
    if (event.key === 'Escape') return setActive(null);
    const step = MOVES[event.key];
    if (!step) return;
    event.preventDefault();
    setActive(Math.min(complete - 1, Math.max(0, shown + step)));
  }

  return (
    <section
      aria-label={`Últimos ${duration(snapshot.windowSeconds)}`}
      className="rounded-xl border border-line bg-surface p-4 lg:col-span-2 lg:col-start-2 lg:row-start-1"
    >
      <div
        ref={ref}
        tabIndex={0}
        onKeyDown={move}
        onBlur={() => setActive(null)}
        aria-label="Gráficos. Use as setas para ler cada intervalo."
        className="flex flex-col gap-1 rounded-lg"
      >
        <h2 className="font-semibold">Operações liquidadas por segundo</h2>
        <p aria-live="polite" className="text-ink-soft">
          <span className="tabular-nums">{clock(timeOf(shown))}</span>
          {': '}
          <strong className="text-ink">{count(rates[shown] ?? 0)}</strong> por segundo
          {share !== null && (
            <>
              , <strong className="text-ink">{percent(share)}</strong> no prazo
            </>
          )}
        </p>
        {width > 0 && (
          <>
            <LiveChart
              label="Operações liquidadas por segundo"
              width={width}
              values={rates}
              max={roundUp(Math.max(...rates))}
              format={compact}
              filled
              active={active}
              onActive={setActive}
            />
            <h2 className="mt-3 font-semibold">
              Liquidadas no prazo, de até {shortTime(snapshot.targetMs)}
            </h2>
            <LiveChart
              label="Parte das operações liquidadas no prazo"
              width={width}
              values={shares}
              max={1}
              format={percent}
              reference={{ value: OBJECTIVE, label: `meta ${percent(OBJECTIVE)}` }}
              times={[minute(0), minute(Math.floor(complete / 2)), 'agora']}
              active={active}
              onActive={setActive}
            />
          </>
        )}
      </div>

      <details className="mt-3">
        <summary className="cursor-pointer text-ink-soft">Ver em tabela, minuto a minuto</summary>
        <MinuteTable snapshot={snapshot} />
      </details>
    </section>
  );
}

/** Os mesmos números dos gráficos, para quem lê melhor em tabela ou usa leitor de tela. */
function MinuteTable({ snapshot }: { snapshot: LiveSnapshot }) {
  const { series, bucketSeconds } = snapshot;
  const perMinute = 60 / bucketSeconds;
  const from = Date.parse(series.from);
  const total = (values: number[], start: number) =>
    values.slice(start, start + perMinute).reduce((sum, value) => sum + value, 0);
  const starts = Array.from(
    { length: Math.ceil(series.settled.length / perMinute) },
    (_, minute) => minute * perMinute,
  );

  return (
    <table className="mt-2 w-full text-right tabular-nums">
      <thead className="text-ink-soft">
        <tr>
          <th className="py-1 text-left font-normal">A partir de</th>
          <th className="font-normal">Recebidas</th>
          <th className="font-normal">Liquidadas</th>
          <th className="font-normal">No prazo</th>
        </tr>
      </thead>
      <tbody>
        {starts.map((start) => {
          const measured = total(series.measured, start);
          return (
            <tr key={start} className="border-t border-line">
              <td className="py-1 text-left">{clock(from + start * bucketSeconds * 1_000)}</td>
              <td>{count(total(series.received, start))}</td>
              <td>{count(total(series.settled, start))}</td>
              <td>{measured > 0 ? percent(total(series.onTime, start) / measured) : '—'}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Totals({ snapshot }: { snapshot: LiveSnapshot }) {
  const { totals, reviewing } = snapshot;
  const [main, ...others] = totals.settledAmounts;
  const [waiting] = reviewing.amounts;
  return (
    <dl
      aria-label={`Últimos ${duration(snapshot.windowSeconds)}`}
      className="grid grid-cols-2 gap-3 lg:col-span-3 lg:row-start-3 lg:grid-cols-5"
    >
      <Tile
        label="Recebidas"
        value={count(totals.received)}
        note={`nos últimos ${duration(snapshot.windowSeconds)}`}
      />
      <Tile label="Liquidadas" value={count(totals.settled)} />
      <Tile
        label="Valor liquidado"
        value={shortMoney(main?.amountCents ?? 0, main?.currency ?? 'BRL')}
        title={money(main?.amountCents ?? 0, main?.currency ?? 'BRL')}
        note={others
          .map(({ currency, amountCents }) => `+ ${money(amountCents, currency)}`)
          .join(' ')}
      />
      <Tile
        label="Enviadas à revisão"
        value={count(totals.flagged)}
        note={totals.received > 0 && `${percent(totals.flagged / totals.received)} das recebidas`}
      />
      <Tile
        label="Em análise agora"
        className="max-lg:col-span-2"
        value={count(reviewing.count)}
        note={
          reviewing.count > 0 && (
            <>
              {waiting && `${money(waiting.amountCents, waiting.currency)}, `}a mais antiga há{' '}
              {duration(reviewing.oldestSeconds)}.{' '}
              <a href={ROUTES.review} className="text-accent underline lg:block">
                Abrir a fila
              </a>
            </>
          )
        }
      />
    </dl>
  );
}

/** Onde os eventos esperam, na ordem em que um pagamento passa pelas etapas. */
function Queues({ snapshot, assessment }: { snapshot: LiveSnapshot; assessment: Assessment }) {
  const { queues } = snapshot;
  const { bottleneck } = assessment;
  const divided = snapshot.unavailableShards !== undefined;

  return (
    <section
      aria-label="Fila de eventos"
      className="rounded-xl border border-line bg-surface p-4 lg:col-start-1 lg:row-start-2"
    >
      <h2 className="font-semibold">Eventos esperando em cada etapa</h2>
      <table className="mt-2 w-full">
        <tbody>
          {assessment.stages
            .filter(({ key }) => divided || key !== 'transfers')
            .map(({ key, label, count: waiting, delaySeconds }) => (
              <Row
                key={key}
                label={label}
                value={
                  key === 'outbox' || (queues.kafka && waiting === 0)
                    ? count(waiting)
                    : queues.kafka
                      ? `até ${count(waiting)}`
                      : '—'
                }
                note={
                  key === 'outbox'
                    ? waiting > 0 && `o mais antigo há ${duration(queues.outbox.oldestSeconds)}`
                    : queues.kafka !== null && waitNote(delaySeconds)
                }
                flag={bottleneck?.key === key && 'maior espera'}
              />
            ))}
          {divided && (
            <Row
              label="Dinheiro em trânsito"
              value={count(queues.inTransit.count)}
              note={
                queues.inTransit.count > 0 &&
                `o mais antigo há ${duration(queues.inTransit.oldestSeconds)}`
              }
            />
          )}
          <Row
            label="Fila de erros (DLQ)"
            value={queues.kafka ? count(queues.kafka.deadLetters) : '—'}
            flag={!!queues.kafka?.deadLetters && 'precisa de análise'}
          />
        </tbody>
      </table>
      <p className="mt-2 text-xs text-ink-soft">
        {queues.kafka
          ? 'No Kafka, o número é um teto: inclui o que o serviço já processou e ainda não confirmou, o que ele faz uma vez por segundo.'
          : 'Sem resposta do Kafka, não há como medir as filas dele.'}
      </p>
    </section>
  );
}

/** A espera de uma etapa do Kafka, que só se estima: pelo tamanho da fila e pelo ritmo do banco. */
function waitNote(delaySeconds: number): string {
  if (!Number.isFinite(delaySeconds)) return 'nada foi liquidado no último meio minuto';
  return delaySeconds >= 1 ? `cerca de ${duration(delaySeconds)} de fila` : 'em dia';
}

interface RowProps {
  label: string;
  value: string;
  note?: string | false;
  flag?: string | false;
}

function Row({ label, value, note, flag }: RowProps) {
  return (
    <tr className="border-t border-line first:border-t-0">
      <th scope="row" className="py-2 text-left font-normal">
        {label}
        {flag && (
          <span className="ml-2 whitespace-nowrap font-medium">
            <span className="text-serious">◆</span> {flag}
          </span>
        )}
        {note && <span className="block text-xs text-ink-soft">{note}</span>}
      </th>
      <td className="py-2 text-right align-top text-base font-semibold tabular-nums">{value}</td>
    </tr>
  );
}
