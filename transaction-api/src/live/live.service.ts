import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  addAmounts,
  addSettleTimes,
  type Amount,
  Database,
  emptySettleTimes,
  type LiveSnapshot,
  SETTLE_TIME_BOUNDS_MS,
  type SettleTimes,
  type Waiting,
} from '@payments/shared';
import type { Env } from '../config.js';
import { KafkaQueueReader } from './kafka-queues.js';

const WINDOW_SECONDS = 600;
const BUCKET_SECONDS = 5;
const BUCKET_MS = BUCKET_SECONDS * 1_000;
const BUCKETS = WINDOW_SECONDS / BUCKET_SECONDS;
const RECENT_BUCKETS = 60 / BUCKET_SECONDS;

/** Quanto se espera por uma transação SQL aberta antes de dar um intervalo por encerrado. */
const MAX_OPEN_MS = 30_000;
/** Folga para uma transação SQL que acabou de começar e ainda não aparece na lista do banco. */
const JUST_STARTED_MS = 1_000;
const MIN_CACHE_MS = 1_000;
/** Cada consulta lê no máximo esta faixa de registros, para nenhuma ficar longa. */
const ID_CHUNK = 200_000;
/** Com muito volume, o tempo de liquidação é medido em uma amostra de cada intervalo. */
const TIMED_PER_BUCKET = 200;
const MAX_ID = '9223372036854775807';

interface Bucket {
  received: number;
  settled: number;
  flagged: number;
  rejected: number;
  amounts: Amount[];
  times: SettleTimes;
}

/** Todo registro criado de `atMs` em diante tem id maior que `id`. */
interface Mark {
  atMs: number;
  id: number;
}

interface Clock {
  now_ms: number;
  mark_ms: number;
  max_id: number;
  oldest_open_ms: number | null;
  commit_times: boolean;
  outbox_count: number;
  outbox_oldest: number;
  transit_count: number;
  transit_oldest: number;
}

interface CountRow {
  bucket: number;
  currency: string | null;
  received: number;
  settled: number;
  amount_cents: number;
  flagged: number;
  rejected: number;
}

interface TimeRow {
  bucket: number;
  slot: number;
  measured: number;
  on_time: number;
}

interface ReviewingRow {
  currency: string;
  count: number;
  amount_cents: number;
  oldest: number;
}

function emptyBucket(): Bucket {
  return {
    received: 0,
    settled: 0,
    flagged: 0,
    rejected: 0,
    amounts: [],
    times: emptySettleTimes(),
  };
}

/**
 * Como a operação está agora, lido da trilha de auditoria: cada serviço já grava ali o que fez, na
 * mesma transação SQL do efeito. Nada foi acrescentado ao caminho do pagamento para alimentar esta
 * tela.
 *
 * A auditoria não tem índice por horário, e criar um deixaria toda gravação mais cara. A leitura
 * usa a chave primária: os ids saem em ordem, então basta saber a partir de qual id estão os
 * registros do período.
 */
@Injectable()
export class LiveService {
  private readonly logger = new Logger(LiveService.name);
  private readonly targetMs: number;

  /** Intervalos encerrados: nenhuma transação SQL aberta ainda pode gravar neles. */
  private closed = new Map<number, Bucket>();
  /** Primeiro intervalo ainda não encerrado. */
  private closedUntil?: number;
  private marks: Mark[] = [];

  private cached?: { snapshot: LiveSnapshot; until: number };
  private reading?: Promise<LiveSnapshot>;

  constructor(
    private readonly db: Database,
    private readonly kafka: KafkaQueueReader,
    config: ConfigService<Env, true>,
  ) {
    this.targetMs = config.get('SETTLE_TARGET_MS', { infer: true });
  }

  /** Quem pede junto recebe a mesma leitura: o custo não cresce com o número de telas abertas. */
  async snapshot(): Promise<LiveSnapshot> {
    if (this.cached && performance.now() < this.cached.until) return this.cached.snapshot;
    this.reading ??= this.read().finally(() => (this.reading = undefined));
    return this.reading;
  }

  private async read(): Promise<LiveSnapshot> {
    const [kafka, measured] = await Promise.all([this.kafka.read(), this.timed()]);
    const snapshot = { ...measured.snapshot, queues: { ...measured.snapshot.queues, kafka } };
    // A leitura não ocupa o banco por mais de um quinto do tempo, por mais lento que ele esteja.
    const rest = Math.max(MIN_CACHE_MS, 4 * measured.elapsedMs);
    this.cached = { snapshot, until: performance.now() + rest };
    return snapshot;
  }

  private async timed(): Promise<{ snapshot: LiveSnapshot; elapsedMs: number }> {
    const startedAt = performance.now();
    try {
      const snapshot = await this.measure();
      return { snapshot, elapsedMs: performance.now() - startedAt };
    } catch (error) {
      this.logger.error(`Banco indisponível: ${(error as Error).message}`);
      throw new ServiceUnavailableException('Banco de dados indisponível');
    }
  }

  private async measure(): Promise<LiveSnapshot> {
    const [clock, reviewing] = await Promise.all([this.readClock(), this.readReviewing()]);
    const last = Math.floor(clock.now_ms / BUCKET_MS);
    const first = last - BUCKETS + 1;

    // Os intervalos encerrados ficam guardados; só os mais novos são lidos de novo.
    const from = Math.max(this.closedUntil ?? first, first);
    const mark = await this.markFor(from * BUCKET_MS, clock.max_id);
    const open = await this.readBuckets(mark.id, clock, from);

    const settledMs = Math.min(clock.now_ms - JUST_STARTED_MS, clock.oldest_open_ms ?? Infinity);
    const closedUntil = Math.max(
      from,
      Math.floor(Math.max(settledMs, clock.now_ms - MAX_OPEN_MS) / BUCKET_MS),
    );
    const closed = new Map([...this.closed].filter(([index]) => index >= first));
    for (const [index, bucket] of open) {
      if (index < closedUntil) closed.set(index, bucket);
    }
    this.closed = closed;
    this.closedUntil = closedUntil;
    const kept = this.marks.filter(({ atMs }) => atMs > mark.atMs);
    this.marks = [mark, ...kept, { atMs: clock.mark_ms, id: clock.max_id }];

    const buckets = Array.from(
      { length: BUCKETS },
      (_, position) => closed.get(first + position) ?? open.get(first + position) ?? emptyBucket(),
    );
    const window = emptySettleTimes();
    const recent = emptySettleTimes();
    buckets.forEach(({ times }, position) => {
      addSettleTimes(window, times);
      if (position >= BUCKETS - RECENT_BUCKETS) addSettleTimes(recent, times);
    });
    const sum = (field: 'received' | 'settled' | 'flagged' | 'rejected') =>
      buckets.reduce((total, bucket) => total + bucket[field], 0);

    return {
      at: new Date(clock.now_ms).toISOString(),
      windowSeconds: WINDOW_SECONDS,
      bucketSeconds: BUCKET_SECONDS,
      targetMs: this.targetMs,
      series: {
        from: new Date(first * BUCKET_MS).toISOString(),
        received: buckets.map(({ received }) => received),
        settled: buckets.map(({ settled }) => settled),
        measured: buckets.map(({ times }) => times.measured),
        onTime: buckets.map(({ times }) => times.onTime),
      },
      totals: {
        received: sum('received'),
        settled: sum('settled'),
        flagged: sum('flagged'),
        rejected: sum('rejected'),
        settledAmounts: addAmounts(...buckets.map(({ amounts }) => amounts)),
      },
      settleTimes: { boundsMs: SETTLE_TIME_BOUNDS_MS, window, recent },
      reviewing: {
        count: reviewing.reduce((total, { count }) => total + count, 0),
        amounts: reviewing.map((row) => ({
          currency: row.currency,
          amountCents: row.amount_cents,
        })),
        oldestSeconds: Math.max(0, ...reviewing.map(({ oldest }) => oldest)),
      },
      queues: {
        outbox: waiting(clock.outbox_count, clock.outbox_oldest),
        inTransit: waiting(clock.transit_count, clock.transit_oldest),
        kafka: null,
      },
    };
  }

  /**
   * O relógio do banco, o maior id gravado e a transação SQL aberta há mais tempo, lidos juntos:
   * `mark_ms` é medido depois de o comando já enxergar `max_id`, e é isso que faz dos dois uma
   * marca válida.
   */
  private async readClock(): Promise<Clock> {
    const { rows } = await this.db.query<Clock>(
      `SELECT floor(extract(epoch FROM statement_timestamp()) * 1000)::float8 AS now_ms,
              ceil(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS mark_ms,
              (SELECT COALESCE(max(id), 0) FROM audit_logs)::float8 AS max_id,
              (SELECT floor(extract(epoch FROM min(xact_start)) * 1000)::float8
                 FROM pg_stat_activity
                WHERE datname = current_database() AND pid <> pg_backend_pid()
                  AND backend_type = 'client backend') AS oldest_open_ms,
              current_setting('track_commit_timestamp') = 'on' AS commit_times,
              outbox.count AS outbox_count, outbox.oldest AS outbox_oldest,
              transit.count AS transit_count, transit.oldest AS transit_oldest
         FROM (SELECT count(*)::int AS count,
                      extract(epoch FROM statement_timestamp() - min(created_at))::int AS oldest
                 FROM outbox_events
                WHERE published_at IS NULL) outbox,
              (SELECT count(*)::int AS count,
                      extract(epoch FROM statement_timestamp() - min(updated_at))::int AS oldest
                 FROM transactions
                WHERE status = 'IN_TRANSIT') transit`,
    );
    return rows[0]!;
  }

  /** A espera conta de quando o antifraude mandou para a revisão, e não da criação. */
  private async readReviewing(): Promise<ReviewingRow[]> {
    const { rows } = await this.db.query<ReviewingRow>(
      `SELECT currency, count(*)::int AS count, sum(amount_cents)::float8 AS amount_cents,
              extract(epoch FROM statement_timestamp() - min(updated_at))::int AS oldest
         FROM transactions
        WHERE status = 'FLAGGED'
        GROUP BY currency`,
    );
    return rows;
  }

  /** A marca mais recente que serve para ler de `fromMs` em diante. */
  private async markFor(fromMs: number, maxId: number): Promise<Mark> {
    const known = this.marks.findLast(({ atMs }) => atMs <= fromMs);
    // Uma marca antiga serviria, mas faria a consulta passar por tudo o que veio depois dela.
    if (known && fromMs - known.atMs <= 2 * MAX_OPEN_MS) return known;
    return { atMs: fromMs, id: await this.findId(fromMs, maxId) };
  }

  /**
   * Na primeira leitura não há marca, e o id inicial é procurado por busca binária. Os ids seguem a
   * ordem de gravação e `created_at` é o início da transação SQL, então um registro pode ter id
   * maior e horário menor que outro. Por isso a busca para em um registro anterior ao período por
   * mais que a duração de uma transação: tudo o que vem antes dele ficou gravado antes do período.
   */
  private async findId(fromMs: number, maxId: number): Promise<number> {
    const before = (fromMs - MAX_OPEN_MS) / 1_000;
    let low = 0;
    let high = maxId;
    while (low < high) {
      const middle = low + Math.ceil((high - low) / 2);
      const { rows } = await this.db.query<{ id: number; before: boolean }>(
        `SELECT id::float8 AS id, created_at < to_timestamp($2::float8) AS before
           FROM audit_logs
          WHERE id >= $1
          ORDER BY id
          LIMIT 1`,
        [middle, before],
      );
      if (rows[0]?.before) low = rows[0].id;
      else high = middle - 1;
    }
    return low;
  }

  private async readBuckets(
    afterId: number,
    clock: Clock,
    from: number,
  ): Promise<Map<number, Bucket>> {
    const buckets = new Map<number, Bucket>();
    const bucketOf = (index: number) => {
      const bucket = buckets.get(index) ?? emptyBucket();
      buckets.set(index, bucket);
      return bucket;
    };

    for (let after = afterId; ; after += ID_CHUNK) {
      const isLast = after + ID_CHUNK >= clock.max_id;
      const range = [after, isLast ? MAX_ID : after + ID_CHUNK, from * BUCKET_SECONDS];

      const counts = await this.db.query<CountRow>(
        `SELECT floor(extract(epoch FROM created_at) / ${BUCKET_SECONDS})::int AS bucket,
                CASE WHEN action = 'SETTLED' THEN new_state->>'currency' END AS currency,
                (count(*) FILTER (WHERE action = 'CREATED'))::int AS received,
                (count(*) FILTER (WHERE action = 'SETTLED'))::int AS settled,
                COALESCE(sum((new_state->>'amount_cents')::bigint)
                           FILTER (WHERE action = 'SETTLED'), 0)::float8 AS amount_cents,
                (count(*) FILTER (WHERE new_state->>'status' = 'FLAGGED'))::int AS flagged,
                (count(*) FILTER (WHERE new_state->>'status' = 'REJECTED'))::int AS rejected
           FROM audit_logs
          WHERE ${IN_RANGE}
            AND action IN ('CREATED', 'RISK_ASSESSED', 'MANUALLY_REVIEWED', 'SETTLED')
            AND ${NOT_A_COPY}
          GROUP BY 1, 2`,
        range,
      );
      const settledIn = new Map<number, number>();
      for (const row of counts.rows) {
        const bucket = bucketOf(row.bucket);
        bucket.received += row.received;
        bucket.settled += row.settled;
        bucket.flagged += row.flagged;
        bucket.rejected += row.rejected;
        if (row.currency) {
          bucket.amounts = addAmounts(bucket.amounts, [
            { currency: row.currency, amountCents: row.amount_cents },
          ]);
        }
        settledIn.set(row.bucket, (settledIn.get(row.bucket) ?? 0) + row.settled);
      }

      const busiest = Math.max(0, ...settledIn.values());
      if (busiest > 0) {
        const oneIn = Math.ceil(busiest / TIMED_PER_BUCKET);
        const times = await this.db.query<TimeRow>(timesQuery(clock.commit_times), [
          ...range,
          oneIn,
          SETTLE_TIME_BOUNDS_MS,
          this.targetMs,
        ]);
        for (const row of times.rows) {
          const { times: total } = bucketOf(row.bucket);
          total.measured += row.measured * oneIn;
          total.onTime += row.on_time * oneIn;
          total.histogram[row.slot]! += row.measured * oneIn;
        }
      }
      if (isLast) return buckets;
    }
  }
}

function waiting(count: number, oldest: number | null): Waiting {
  return { count, oldestSeconds: Math.max(0, oldest ?? 0) };
}

const IN_RANGE = `id > $1 AND id <= $2 AND created_at >= to_timestamp($3::float8)
            AND entity_type = 'TRANSACTION'`;

/** A divisão que recebe um Pix de outra também registra a liquidação; quem conta é a de origem. */
const NOT_A_COPY = `NOT (action = 'SETTLED' AND new_state ? 'from_shard')`;

/**
 * Tempo de cada operação, de quando o banco começou a gravar o pedido até a liquidação valer. Com
 * o carimbo de commit ligado no PostgreSQL, a liquidação conta do commit; sem ele, do início da
 * transação SQL que liquidou, alguns milissegundos antes.
 *
 * Fica de fora o que passou pela revisão manual: ali quem dita o tempo é uma pessoa.
 */
function timesQuery(commitTimes: boolean): string {
  const settledAt = commitTimes
    ? 'COALESCE(pg_xact_commit_timestamp(xmin), created_at)'
    : 'created_at';
  return `
    WITH sampled AS (
      SELECT entity_id, created_at, ${settledAt} AS settled_at
        FROM audit_logs
       WHERE ${IN_RANGE}
         AND action = 'SETTLED' AND ${NOT_A_COPY}
         AND id % $4::bigint = 0
    ), timed AS (
      SELECT floor(extract(epoch FROM s.created_at) / ${BUCKET_SECONDS})::int AS bucket,
             extract(epoch FROM s.settled_at - history.created_at) * 1000 AS ms
        FROM sampled s
       CROSS JOIN LATERAL (
         SELECT min(created_at) FILTER (WHERE action = 'CREATED') AS created_at,
                bool_or(action = 'MANUALLY_REVIEWED') AS reviewed
           FROM audit_logs
          WHERE entity_type = 'TRANSACTION' AND entity_id = s.entity_id
       ) history
       WHERE history.created_at IS NOT NULL AND NOT history.reviewed
    )
    SELECT bucket, width_bucket(ms, $5::numeric[]) AS slot, count(*)::int AS measured,
           (count(*) FILTER (WHERE ms <= $6))::int AS on_time
      FROM timed
     GROUP BY 1, 2`;
}
