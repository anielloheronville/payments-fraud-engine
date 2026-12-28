import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type EventEnvelope,
  type EventTransaction,
  Outbox,
  parseTransactionReference,
  PermanentError,
  Shard,
  type TransactionReference,
} from '@payments/shared';
import type { PoolClient } from 'pg';
import type { Env } from './config.js';
import { InternalAccounts } from './internal-accounts.js';
import { audit, entriesOf, postEntries } from './journal.js';
import { type LedgerEntry, postPurchase, postReversal, postTransfer } from './posting.js';
import { type Payer, transferSent } from './transfer-events.js';

interface TransactionRow extends EventTransaction {
  original_transaction_id: string | null;
  status: string;
}

interface Settlement {
  transaction: TransactionRow;
  entries: LedgerEntry[];
  /** Divisão que ainda precisa creditar quem recebe, se não for esta. */
  destination: number | null;
  traceId: string | null;
}

/** Situações em que esta divisão já lançou a transação. */
const POSTED = ['IN_TRANSIT', 'SETTLED', 'RETURNED', 'REFUNDED'];

@Injectable()
export class LedgerService {
  private readonly feeBps: number;

  constructor(
    private readonly accounts: InternalAccounts,
    private readonly outbox: Outbox,
    private readonly shard: Shard,
    config: ConfigService<Env, true>,
  ) {
    this.feeBps = config.get('LEDGER_FEE_BPS', { infer: true });
  }

  /**
   * Lança as transações de um lote de eventos, atualiza os saldos e as marca como SETTLED, ou como
   * IN_TRANSIT quando quem recebe está em outra divisão. Tudo usa o `client` do consumer e é
   * confirmado junto. O banco ainda confere se cada lançamento fecha (veja trg_ledger_balance em
   * db/init.sql).
   */
  async handle(client: PoolClient, events: EventEnvelope[]): Promise<Record<string, unknown>> {
    const references = events.map((event) =>
      parseTransactionReference(event, 'TRANSACTION_APPROVED'),
    );
    const transactions = await lockTransactions(client, references);
    const originals = await entriesOf(
      client,
      [...transactions.values()].flatMap((row) => row.original_transaction_id ?? []),
    );

    const settlements = new Map<string, Settlement>();
    let skipped = 0;
    for (const [index, { transactionId }] of references.entries()) {
      const transaction = transactions.get(transactionId);
      if (!transaction) throw new PermanentError('Transação do evento não existe no banco');
      const { status } = transaction;
      if (POSTED.includes(status) || settlements.has(transactionId)) {
        skipped += 1; // já lançada, antes ou neste mesmo lote
        continue;
      }
      // O evento avisa, mas quem autoriza mover dinheiro é a situação gravada no banco.
      if (status !== 'APPROVED') {
        throw new PermanentError(`Transação não está aprovada: ${status}`);
      }
      const destination = this.remoteShard(transaction);
      settlements.set(transactionId, {
        transaction,
        entries: await this.post(transaction, destination, originals),
        destination,
        traceId: events[index]!.trace_id,
      });
    }

    const settled = [...settlements.values()];
    if (settled.length > 0) await this.record(client, settled);
    const sent = settled.filter(({ destination }) => destination).length;
    return { settled: settled.length - sent, sent, skipped };
  }

  /** Divisão de quem recebe, ou null se for esta mesma. */
  private remoteShard({ counterparty_id: counterparty }: TransactionRow): number | null {
    if (!counterparty || this.shard.owns(counterparty)) return null;
    return this.shard.shardOf(counterparty);
  }

  private async post(
    { type, account_id: account, ...transaction }: TransactionRow,
    destination: number | null,
    originals: Map<string, LedgerEntry[]>,
  ): Promise<LedgerEntry[]> {
    const { currency } = transaction;
    const amountCents = BigInt(transaction.amount_cents);
    if (type === 'REFUND') {
      const original = originals.get(transaction.original_transaction_id!);
      if (!original) throw new PermanentError('A transação a estornar não tem lançamentos');
      return postReversal(original);
    }
    if (type === 'DEPOSIT') {
      return postTransfer(amountCents, await this.accounts.bankCash(currency), account);
    }
    // Para outra divisão vai o valor cheio: a tarifa é lançada lá, onde está o lojista.
    if (destination) {
      const inTransit = await this.accounts.inTransit(destination, currency);
      return postTransfer(amountCents, account, inTransit);
    }
    const receiver = transaction.counterparty_id!; // só é nulo no depósito
    if (type === 'PIX') return postTransfer(amountCents, account, receiver);
    return postPurchase(amountCents, this.feeBps, {
      customer: account,
      merchant: receiver,
      platformFee: await this.accounts.platformFee(currency),
    });
  }

  private async record(client: PoolClient, settlements: Settlement[]): Promise<void> {
    const statusOf = ({ destination }: Settlement) => (destination ? 'IN_TRANSIT' : 'SETTLED');
    await client.query(
      `UPDATE transactions t
          SET status = s.status, updated_at = NOW()
         FROM unnest($1::uuid[], $2::timestamptz[], $3::text[]) AS s (id, created_at, status)
        WHERE t.id = s.id AND t.created_at = s.created_at`,
      [
        settlements.map(({ transaction }) => transaction.id),
        settlements.map(({ transaction }) => transaction.created_at),
        settlements.map(statusOf),
      ],
    );
    for (const action of ['SETTLED', 'IN_TRANSIT']) {
      await audit(
        client,
        action,
        settlements
          .filter((settlement) => statusOf(settlement) === action)
          .map((settlement) => ({
            transactionId: settlement.transaction.id,
            oldState: { status: 'APPROVED' },
            newState: {
              status: action,
              ...(settlement.destination
                ? { to_shard: settlement.destination }
                : {
                    amount_cents: Number(settlement.transaction.amount_cents),
                    currency: settlement.transaction.currency,
                    ...(settlement.transaction.type === 'PURCHASE' && {
                      fee_cents: feeOf(settlement),
                    }),
                  }),
              trace_id: settlement.traceId,
            },
          })),
      );
    }
    await this.send(
      client,
      settlements.filter(({ destination }) => destination),
    );
    await postEntries(
      client,
      settlements.flatMap(({ transaction: { id, currency }, entries }) =>
        entries.map((entry) => ({ ...entry, transactionId: id, currency })),
      ),
    );
  }

  /** Avisa as outras divisões do dinheiro que está a caminho delas. */
  private async send(client: PoolClient, settlements: Settlement[]): Promise<void> {
    if (settlements.length === 0) return;
    const { rows } = await client.query<Payer & { id: string }>(
      `SELECT id, external_ref, account_type AS type, status FROM accounts WHERE id = ANY($1)`,
      [settlements.map(({ transaction }) => transaction.account_id)],
    );
    const payers = new Map(rows.map(({ id, ...payer }) => [id, payer]));
    await this.outbox.enqueue(
      client,
      ...settlements.map(({ transaction, traceId }) =>
        transferSent(this.shard, {
          transaction: { ...transaction, counterparty_id: transaction.counterparty_id! },
          originalTransactionId: transaction.original_transaction_id,
          payer: payers.get(transaction.account_id)!,
          traceId,
        }),
      ),
    );
  }
}

async function lockTransactions(
  client: PoolClient,
  references: TransactionReference[],
): Promise<Map<string, TransactionRow>> {
  const { rows } = await client.query<TransactionRow>(
    `SELECT t.id, t.type, t.account_id, t.counterparty_id, t.original_transaction_id,
            t.amount_cents, t.currency, t.status, t.created_at
       FROM unnest($1::uuid[], $2::timestamptz[]) AS e (id, created_at)
       JOIN transactions t ON t.id = e.id AND t.created_at = e.created_at
        FOR UPDATE OF t`,
    [
      references.map((reference) => reference.transactionId),
      references.map((reference) => reference.createdAt),
    ],
  );
  return new Map(rows.map((row) => [row.id, row]));
}

/** A tarifa é o que o cliente pagou e não chegou ao lojista. */
function feeOf({ transaction, entries }: Settlement): number {
  const paid = entries.find((entry) => entry.type === 'DEBIT')!.amountCents;
  const received =
    entries.find((entry) => entry.accountId === transaction.counterparty_id)?.amountCents ?? 0n;
  return Number(paid - received);
}
