/**
 * O final do endereço que abre a tela "Ao vivo" no painel. O painel escolhe a tela por ele, e o
 * vigia de alertas monta com ele o link do aviso.
 */
export const LIVE_SCREEN = '#/ao-vivo';

/** Do que a tela "Ao vivo" é feita. A API de cada divisão responde isto, e o gateway soma. */
export interface LiveSnapshot {
  /** Horário da leitura, pelo relógio do banco de dados. */
  at: string;
  windowSeconds: number;
  bucketSeconds: number;
  /** Meta de prazo: uma operação está no prazo se for liquidada em até este tempo. */
  targetMs: number;
  /** Um valor por intervalo, do mais antigo ao mais novo. Os últimos ainda podem crescer. */
  series: {
    from: string;
    received: number[];
    settled: number[];
    /** Operações com o tempo medido e, delas, as que ficaram no prazo. */
    measured: number[];
    onTime: number[];
  };
  /** O que aconteceu na janela inteira. */
  totals: {
    received: number;
    settled: number;
    /** Mandadas para a revisão manual. */
    flagged: number;
    /** Recusadas por um analista. */
    rejected: number;
    settledAmounts: Amount[];
  };
  settleTimes: {
    /** Limite superior, em ms, de cada faixa dos histogramas. */
    boundsMs: number[];
    window: SettleTimes;
    /** Só o último minuto: é o que diz como o sistema está agora. */
    recent: SettleTimes;
  };
  /** Esperando a decisão de um analista neste momento, e há quanto tempo espera a mais antiga. */
  reviewing: { count: number; amounts: Amount[]; oldestSeconds: number };
  queues: {
    /** Eventos gravados que ainda não foram publicados no Kafka. */
    outbox: Waiting;
    /** Dinheiro que saiu de uma divisão e ainda não teve resposta da outra. */
    inTransit: Waiting;
    /** Nulo quando o Kafka não responde. */
    kafka: KafkaQueues | null;
  };
  /** Só pelo gateway: divisões que não responderam, cujos números não estão na soma. */
  unavailableShards?: number[];
}

export interface Amount {
  currency: string;
  amountCents: number;
}

export interface Waiting {
  count: number;
  oldestSeconds: number;
}

/** Eventos publicados que cada serviço ainda não processou. */
export interface KafkaQueues {
  fraud: number;
  ledger: number;
  /** Avisos entre divisões; zero com o banco sem divisões. */
  transfers: number;
  deadLetters: number;
}

/**
 * Tempos da criação à liquidação. Com muito volume são medidos por amostra, e cada operação
 * medida já vem multiplicada pelas que representa.
 */
export interface SettleTimes {
  measured: number;
  onTime: number;
  /** Quantas ficaram em cada faixa de SETTLE_TIME_BOUNDS_MS, mais uma para as acima da última. */
  histogram: number[];
}

/** Limite superior, em ms, de cada faixa de tempo. Faixas somam entre divisões; percentis, não. */
export const SETTLE_TIME_BOUNDS_MS = [
  100, 250, 500, 750, 1_000, 1_500, 2_000, 2_500, 3_000, 4_000, 5_000, 7_500, 10_000, 15_000,
  30_000, 60_000,
];

export function emptySettleTimes(): SettleTimes {
  return {
    measured: 0,
    onTime: 0,
    histogram: Array.from({ length: SETTLE_TIME_BOUNDS_MS.length + 1 }, () => 0),
  };
}

export function addSettleTimes(total: SettleTimes, part: SettleTimes): void {
  total.measured += part.measured;
  total.onTime += part.onTime;
  part.histogram.forEach((count, slot) => (total.histogram[slot]! += count));
}

/** Soma valores por moeda. */
export function addAmounts(...lists: Amount[][]): Amount[] {
  const totals = new Map<string, number>();
  for (const { currency, amountCents } of lists.flat()) {
    totals.set(currency, (totals.get(currency) ?? 0) + amountCents);
  }
  return [...totals].map(([currency, amountCents]) => ({ currency, amountCents }));
}
