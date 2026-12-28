const PLOT_HEIGHT = 104;
/** Cabe o rótulo da linha de referência, que fica no eixo para nunca cobrir os dados. */
const LEFT = 62;
const RIGHT = 10;
const TOP = 10;
const TIME_AXIS = 22;

interface Props {
  label: string;
  width: number;
  /** Um valor por intervalo; nulo onde não houve o que medir. */
  values: (number | null)[];
  max: number;
  format: (value: number) => string;
  /** Preenche a área sob a linha: para quantidades, que partem do zero. */
  filled?: boolean;
  reference?: { value: number; label: string };
  /** Horários do começo, do meio e do fim; só no gráfico de baixo, que dá o eixo aos dois. */
  times?: [string, string, string];
  active: number | null;
  onActive: (index: number | null) => void;
}

/** Sequências de intervalos seguidos com valor. */
function runs(values: (number | null)[]): number[][] {
  const found: number[][] = [];
  values.forEach((value, index) => {
    if (value === null) return;
    if (values[index - 1] == null) found.push([]);
    found.at(-1)!.push(index);
  });
  return found;
}

/** Uma série no tempo. A leitura de cada intervalo fica com quem usa, que conhece as duas séries. */
export function LiveChart(props: Props) {
  const { label, width, values, max, format, filled, reference, times, active, onActive } = props;
  const plotWidth = Math.max(0, width - LEFT - RIGHT);
  const bottom = TOP + PLOT_HEIGHT;
  const x = (index: number) => LEFT + (index / Math.max(1, values.length - 1)) * plotWidth;
  const y = (value: number) => bottom - (Math.min(value, max) / max) * PLOT_HEIGHT;
  const point = (index: number) => `${x(index).toFixed(1)},${y(values[index]!).toFixed(1)}`;

  const lines = runs(values);
  const activeValue = active === null ? null : (values[active] ?? null);

  function locate(event: React.PointerEvent<SVGRectElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    const index = Math.round(((event.clientX - box.left) / box.width) * (values.length - 1));
    onActive(Math.min(values.length - 1, Math.max(0, index)));
  }

  return (
    <svg
      role="img"
      aria-label={label}
      width={width}
      height={bottom + (times ? TIME_AXIS : 6)}
      className="block text-[11px]"
    >
      {[0, max / 2, max].map((tick) => (
        <g key={tick}>
          <line x1={LEFT} x2={LEFT + plotWidth} y1={y(tick)} y2={y(tick)} className="stroke-line" />
          {/* Onde o rótulo da referência ocuparia o mesmo lugar, fica só o dela. */}
          {(!reference || Math.abs(y(tick) - y(reference.value)) > 12) && (
            <text
              x={LEFT - 8}
              y={y(tick) + 4}
              textAnchor="end"
              className="fill-ink-soft tabular-nums"
            >
              {format(tick)}
            </text>
          )}
        </g>
      ))}

      {filled &&
        lines.map((run) => (
          <path
            key={run[0]}
            d={`M${x(run[0]!).toFixed(1)},${bottom} L${run.map(point).join(' L')} L${x(run.at(-1)!).toFixed(1)},${bottom} Z`}
            className="fill-series"
            opacity={0.1}
          />
        ))}
      {reference && (
        <>
          <line
            x1={LEFT}
            x2={LEFT + plotWidth}
            y1={y(reference.value)}
            y2={y(reference.value)}
            className="stroke-ink-soft"
            strokeWidth={1.5}
            strokeDasharray="6 4"
          />
          <text
            x={LEFT - 8}
            y={y(reference.value) + 4}
            textAnchor="end"
            className="fill-ink-soft tabular-nums"
          >
            {reference.label}
          </text>
        </>
      )}
      {lines.map((run) =>
        run.length === 1 ? (
          // Um intervalo com valor entre dois sem: não há linha para ligar.
          <circle
            key={run[0]}
            cx={x(run[0]!)}
            cy={y(values[run[0]!]!)}
            r={2}
            className="fill-series"
          />
        ) : (
          <path
            key={run[0]}
            d={`M${run.map(point).join(' L')}`}
            fill="none"
            className="stroke-series"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ),
      )}

      {active !== null && (
        <>
          <line x1={x(active)} x2={x(active)} y1={TOP} y2={bottom} className="stroke-neutral" />
          {activeValue !== null && (
            <circle
              cx={x(active)}
              cy={y(activeValue)}
              r={5}
              className="fill-series stroke-surface"
              strokeWidth={2}
            />
          )}
        </>
      )}

      {times?.map((time, position) => (
        <text
          key={position}
          x={LEFT + (position / 2) * plotWidth}
          y={bottom + 16}
          textAnchor={(['start', 'middle', 'end'] as const)[position]}
          className="fill-ink-soft tabular-nums"
        >
          {time}
        </text>
      ))}

      {/* A área inteira responde, e não só a linha: no celular, ninguém acerta 2 px com o dedo. */}
      <rect
        x={LEFT}
        y={TOP}
        width={plotWidth}
        height={PLOT_HEIGHT}
        fill="transparent"
        style={{ touchAction: 'pan-y' }}
        onPointerDown={locate}
        onPointerMove={locate}
        onPointerLeave={(event) => event.pointerType === 'mouse' && onActive(null)}
      />
    </svg>
  );
}
