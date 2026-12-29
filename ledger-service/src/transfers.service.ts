import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { type EventEnvelope, Outbox, PermanentError, Shard } from '@payments/shared';
import type { PoolClient } from 'pg';
import type { Env } from './config.js';
import { InternalAccounts } from './internal-accounts.js';
import { audit, entriesOf, type JournalLine, postEntries } from './journal.js';
import { type LedgerEntry, postPurchase, postReversal, postTransfer } from './posting.js';
import {
  type IncomingTransfer,
  parseIncoming,
  parseTransfer,
  type Transfer,
  transferAnswer,
} from './transfer-events.js';

/**
 * O lado de cá das transferências entre divisões do banco.
 *
 * Não há uma transação única em dois bancos de dados: se um deles parasse no meio, travaria o
 * outro. Cada divisão grava o seu lado, que fecha sozinho contra a conta de dinheiro em trânsito,
 * e avisa a outra pelo outbox. Se uma parar, o dinheiro espera em trânsito, visível, e segue
 * quando ela voltar.
 */
@Injectable()
export class TransfersService {
  private readonly feeBps: number;

  constructor(
    private readonly accounts: InternalAccounts,
    private readonly outbox: Outbox,
    private readonly shard: Shard,
    config: ConfigService<Env, true>,
  ) {
    this.feeBps = config.get('LEDGER_FEE_BPS', { infer: true });
  }

  async handle(client: PoolClient, events: EventEnvelope[]): Promise<Record<string, unknown>> {
    const transfers = events.map(parseTransfer);
    const only = (type: Transfer['eventType']) =>
      transfers.filter(({ eventType }) => eventType === type);

    // As respostas vêm antes: um estorno pode chegar no mesmo lote que confirma a transação
    // original, e só vale depois dela.
    const confirmed = await this.confirm(client, only('TRANSFER_SETTLED'));
    const returned = await this.takeBack(client, only('TRANSFER_RETURNED'));
    const received = await this.receive(client, only('TRANSFER_SENT').map(parseIncoming));

    await postEntries(client, [...returned.lines, ...received.lines]);
    return {
      confirmed,
      returned: returned.count,
      received: received.count,
      refused: received.refused,
    };
  }

  /** Na origem: o dinheiro chegou ao destino. */
  private async confirm(client: PoolClient, transfers: Transfer[]): Promise<number> {
    const changed = await this.finish(client, transfers, 'SETTLED');
    await audit(
      client,
      'SETTLED',
      changed.map(({ transactionId, traceId, amountCents, currency }) => ({
        transactionId,
        oldState: { status: 'IN_TRANSIT' },
        newState: { status: 'SETTLED', amount_cents: amountCents, currency, trace_id: traceId },
      })),
    );
    return changed.length;
  }

  /** Na origem: o destino não pôde receber, e o dinheiro volta para a conta de quem enviou. */
  private async takeBack(
    client: PoolClient,
    transfers: Transfer[],
  ): Promise<{ count: number; lines: JournalLine[] }> {
    const changed = await this.finish(client, transfers, 'RETURNED');
    const sent = await entriesOf(
      client,
      changed.map(({ transactionId }) => transactionId),
    );
    await audit(
      client,
      'RETURNED',
      changed.map(({ transactionId, traceId, payload }) => ({
        transactionId,
        oldState: { status: 'IN_TRANSIT' },
        newState: { status: 'RETURNED', reason: payload.reason, trace_id: traceId },
      })),
    );
    return {
      count: changed.length,
      lines: changed.flatMap(({ transactionId, payload }) =>
        toLines(transactionId, String(payload.currency), postReversal(sent.get(transactionId)!)),
      ),
    };
  }

  /**
   * Encerra as que ainda estão em trânsito; uma resposta repetida não encontra mais nenhuma. O
   * valor devolvido é o gravado aqui, e não o do evento.
   */
  private async finish(
    client: PoolClient,
    transfers: Transfer[],
    status: 'SETTLED' | 'RETURNED',
  ): Promise<(Transfer & { amountCents: number; currency: string })[]> {
    if (transfers.length === 0) return [];
    const { rows } = await client.query<{ id: string; amount_cents: string; currency: string }>(
      `UPDATE transactions t
          SET status = $3, updated_at = NOW()
         FROM unnest($1::uuid[], $2::timestamptz[]) AS s (id, created_at)
        WHERE t.id = s.id AND t.created_at = s.created_at AND t.status = 'IN_TRANSIT'
        RETURNING t.id, t.amount_cents, t.currency`,
      [
        transfers.map(({ transactionId }) => transactionId),
        transfers.map(({ createdAt }) => createdAt),
        status,
      ],
    );
    const pending = new Map(rows.map((row) => [row.id, row]));
    return transfers.flatMap((transfer) => {
      const row = pending.get(transfer.transactionId);
      if (!row) return [];
      pending.delete(transfer.transactionId);
      return { ...transfer, amountCents: Number(row.amount_cents), currency: row.currency };
    });
  }

  /** No destino: credita quem recebe, ou avisa a origem de que a conta não pode receber. */
  private async receive(
    client: PoolClient,
    transfers: IncomingTransfer[],
  ): Promise<{ count: number; refused: number; lines: JournalLine[] }> {
    if (transfers.length === 0) return { count: 0, refused: 0, lines: [] };

    const refusals = await findRefusals(client, transfers);
    const accepted = transfers.filter(({ transactionId }) => !refusals.has(transactionId));
    const refunds = accepted.flatMap(({ originalTransactionId }) => originalTransactionId ?? []);
    // Trava as originais antes de ler os lançamentos que serão desfeitos.
    await client.query('SELECT 1 FROM transactions WHERE id = ANY($1) ORDER BY id FOR UPDATE', [
      refunds,
    ]);
    const originals = await entriesOf(client, refunds);

    const entries = new Map<string, LedgerEntry[]>();
    for (const transfer of accepted) {
      entries.set(transfer.transactionId, await this.post(transfer, originals));
    }

    await saveCopies(client, accepted);
    await markRefunded(client, accepted);
    await audit(
      client,
      'SETTLED',
      accepted.map(({ transactionId, transaction, traceId }) => ({
        transactionId,
        oldState: null,
        newState: {
          status: 'SETTLED',
          from_shard: this.shard.shardOf(transaction.account_id),
          trace_id: traceId,
        },
      })),
    );
    await audit(
      client,
      'TRANSFER_REFUSED',
      transfers.flatMap(({ transactionId, transaction, traceId }) => {
        const reason = refusals.get(transactionId);
        if (!reason) return [];
        const from_shard = this.shard.shardOf(transaction.account_id);
        return {
          transactionId,
          oldState: null,
          newState: { reason, from_shard, trace_id: traceId },
        };
      }),
    );
    await this.outbox.enqueue(
      client,
      ...transfers.map((transfer) =>
        transferAnswer(this.shard, transfer, refusals.get(transfer.transactionId) ?? null),
      ),
    );
    return {
      count: accepted.length,
      refused: refusals.size,
      lines: accepted.flatMap(({ transactionId, transaction }) =>
        toLines(transactionId, transaction.currency, entries.get(transactionId)!),
      ),
    };
  }

  /** O débito, que na origem foi da conta do cliente, aqui é da conta de dinheiro em trânsito. */
  private async post(
    { transaction, originalTransactionId }: IncomingTransfer,
    originals: Map<string, LedgerEntry[]>,
  ): Promise<LedgerEntry[]> {
    const { type, account_id, counterparty_id: receiver, currency } = transaction;
    const amountCents = BigInt(transaction.amount_cents);
    if (type === 'REFUND') {
      const original = originals.get(originalTransactionId!);
      if (!original) throw new PermanentError('A transação a estornar não tem lançamentos');
      return postReversal(original);
    }
    const inTransit = await this.accounts.inTransit(this.shard.shardOf(account_id), currency);
    if (type === 'PIX') return postTransfer(amountCents, inTransit, receiver);
    return postPurchase(amountCents, this.feeBps, {
      customer: inTransit,
      merchant: receiver,
      platformFee: await this.accounts.platformFee(currency),
    });
  }
}

/**
 * Por que cada transferência não pode entrar, quando não pode. A divisão de origem já consultou a
 * conta ao criar a operação, mas ela pode ter sido bloqueada desde então.
 */
async function findRefusals(
  client: PoolClient,
  transfers: IncomingTransfer[],
): Promise<Map<string, string>> {
  const { rows } = await client.query<{ id: string; status: string; currency: string }>(
    `SELECT id, status, currency FROM accounts
      WHERE id = ANY($1) AND is_local AND account_type IN ('CUSTOMER', 'MERCHANT')`,
    [transfers.map(({ transaction }) => transaction.counterparty_id)],
  );
  const accounts = new Map(rows.map((row) => [row.id, row]));

  const refusals = new Map<string, string>();
  for (const { transactionId, transaction } of transfers) {
    const account = accounts.get(transaction.counterparty_id.toLowerCase());
    if (!account) refusals.set(transactionId, 'ACCOUNT_NOT_FOUND');
    // Um estorno devolve dinheiro que já era da conta: entra mesmo que ela esteja bloqueada.
    else if (transaction.type === 'REFUND') continue;
    else if (account.status !== 'ACTIVE') refusals.set(transactionId, 'ACCOUNT_NOT_ACTIVE');
    else if (account.currency !== transaction.currency) {
      refusals.set(transactionId, 'CURRENCY_MISMATCH');
    }
  }
  return refusals;
}

/**
 * Guarda uma cópia de cada transação recebida, para o extrato e para um estorno. A chave primária
 * é a mesma da origem: se um dinheiro chegasse duas vezes, a segunda seria recusada aqui.
 */
async function saveCopies(client: PoolClient, transfers: IncomingTransfer[]): Promise<void> {
  if (transfers.length === 0) return;
  // Em ordem, para que dois lotes que conheçam as mesmas contas não esperem um pelo outro.
  const payers = new Map(
    transfers.map(({ transaction, payer }) => [
      transaction.account_id,
      { ...payer, currency: transaction.currency },
    ]),
  );
  const ids = [...payers.keys()].sort();
  const known = ids.map((id) => payers.get(id)!);
  await client.query(
    `INSERT INTO accounts (id, external_ref, account_type, status, currency, is_local)
     SELECT id, external_ref, account_type, status, currency, FALSE
       FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[])
            AS p (id, external_ref, account_type, status, currency)
     ON CONFLICT DO NOTHING`,
    [
      ids,
      known.map((payer) => payer.external_ref),
      known.map((payer) => payer.type),
      known.map((payer) => payer.status),
      known.map((payer) => payer.currency),
    ],
  );
  await client.query(
    `INSERT INTO transactions
       (id, type, account_id, counterparty_id, original_transaction_id, amount_cents, currency,
        status, is_copy, created_at)
     SELECT id, type, account_id, counterparty_id, original_id, amount_cents, currency,
            'SETTLED', TRUE, created_at
       FROM unnest($1::uuid[], $2::text[], $3::uuid[], $4::uuid[], $5::uuid[], $6::bigint[],
                   $7::text[], $8::timestamptz[])
            AS t (id, type, account_id, counterparty_id, original_id, amount_cents, currency,
                  created_at)`,
    [
      transfers.map(({ transaction }) => transaction.id),
      transfers.map(({ transaction }) => transaction.type),
      transfers.map(({ transaction }) => transaction.account_id),
      transfers.map(({ transaction }) => transaction.counterparty_id),
      transfers.map(({ originalTransactionId }) => originalTransactionId),
      transfers.map(({ transaction }) => transaction.amount_cents),
      transfers.map(({ transaction }) => transaction.currency),
      transfers.map(({ createdAt }) => createdAt),
    ],
  );
}

/** Quando o que chega é um estorno, a transação original desta divisão muda de situação. */
async function markRefunded(client: PoolClient, transfers: IncomingTransfer[]): Promise<void> {
  const refunds = transfers.filter(({ originalTransactionId }) => originalTransactionId);
  if (refunds.length === 0) return;
  await client.query(
    `UPDATE transactions SET status = 'REFUNDED', updated_at = NOW() WHERE id = ANY($1)`,
    [refunds.map(({ originalTransactionId }) => originalTransactionId)],
  );
  await audit(
    client,
    'REFUNDED',
    refunds.map(({ transactionId, originalTransactionId, traceId }) => ({
      transactionId: originalTransactionId!,
      oldState: { status: 'SETTLED' },
      newState: { status: 'REFUNDED', refund_id: transactionId, trace_id: traceId },
    })),
  );
}

function toLines(transactionId: string, currency: string, entries: LedgerEntry[]): JournalLine[] {
  return entries.map((entry) => ({ ...entry, transactionId, currency }));
}
