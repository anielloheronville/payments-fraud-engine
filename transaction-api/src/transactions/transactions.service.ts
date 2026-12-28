import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Database,
  type EventTransaction,
  Outbox,
  riskDecisionEvent,
  Shard,
  TOPICS,
  transactionEvent,
} from '@payments/shared';
import type { PoolClient } from 'pg';
import { AccountDirectory } from '../accounts/account-directory.js';
import { holdFunds } from '../accounts/balances.js';
import type { Env } from '../config.js';
import type { CreateTransactionDto } from './create-transaction.dto.js';
import type { CreateDepositDto, CreatePixDto } from './transfers.dto.js';

const COLUMNS = `t.id, t.type, t.account_id, t.counterparty_id, t.original_transaction_id,
  t.amount_cents, t.currency, t.payment_token, t.card_brand, t.card_last4, t.card_bin, t.status,
  t.client_ip_hash, t.created_at`;

interface TransactionRow extends EventTransaction {
  original_transaction_id: string | null;
  payment_token: string | null;
  card_brand: string | null;
  card_last4: string | null;
  card_bin: string | null;
  status: string;
  client_ip_hash: string | null;
}

export interface TransactionView {
  id: string;
  type: string;
  status: string;
  accountId: string;
  counterpartyId: string | null;
  originalTransactionId: string | null;
  amountCents: number;
  currency: string;
  cardBrand: string | null;
  cardLast4: string | null;
  createdAt: string;
}

export interface CreateResult {
  transaction: TransactionView;
  replayed: boolean;
}

type AccountType = 'CUSTOMER' | 'MERCHANT';

interface Participant {
  id: string;
  label: string;
  types: AccountType[];
}

type NewTransaction = Pick<TransactionRow, 'type' | 'account_id' | 'counterparty_id' | 'currency'> &
  Partial<TransactionRow> & { amount_cents: string };

/** Um pedido de compra, Pix ou depósito, já validado. */
interface Operation {
  transaction: NewTransaction;
  participants: Participant[];
  /** Quem escolheu a Idempotency-Key: contas diferentes podem usar chaves iguais. */
  keyOwner: string;
  requestHash: string;
}

@Injectable()
export class TransactionsService {
  constructor(
    private readonly db: Database,
    private readonly outbox: Outbox,
    private readonly shard: Shard,
    private readonly directory: AccountDirectory,
    private readonly config: ConfigService<Env, true>,
  ) {}

  purchase(
    dto: CreateTransactionDto,
    idempotencyKey: string,
    traceId: string,
  ): Promise<CreateResult> {
    const clientIpHash = this.hashIp(dto.clientIp);
    const operation: Operation = {
      transaction: {
        type: 'PURCHASE',
        account_id: dto.accountId,
        counterparty_id: dto.merchantId,
        amount_cents: String(dto.amountCents),
        currency: dto.currency,
        payment_token: dto.paymentToken,
        card_brand: dto.cardBrand ?? null,
        card_last4: dto.cardLast4 ?? null,
        card_bin: dto.cardBin ?? null,
        client_ip_hash: clientIpHash,
      },
      participants: [
        { id: dto.accountId, label: 'Conta do cliente', types: ['CUSTOMER'] },
        { id: dto.merchantId, label: 'Conta do lojista', types: ['MERCHANT'] },
      ],
      keyOwner: dto.merchantId,
      requestHash: hashRequest(
        dto.accountId.toLowerCase(),
        dto.amountCents,
        dto.currency,
        dto.paymentToken,
        dto.cardBrand ?? null,
        dto.cardLast4 ?? null,
        dto.cardBin ?? null,
        clientIpHash,
      ),
    };
    return this.create(operation, idempotencyKey, traceId);
  }

  async pix(dto: CreatePixDto, idempotencyKey: string, traceId: string): Promise<CreateResult> {
    const destination = dto.destinationAccountId.toLowerCase();
    if (dto.accountId.toLowerCase() === destination) {
      throw unprocessable('SAME_ACCOUNT', 'A conta de destino deve ser diferente da de origem');
    }
    const clientIpHash = this.hashIp(dto.clientIp);
    const operation: Operation = {
      transaction: {
        type: 'PIX',
        account_id: dto.accountId,
        counterparty_id: dto.destinationAccountId,
        amount_cents: String(dto.amountCents),
        currency: 'BRL',
        client_ip_hash: clientIpHash,
      },
      participants: [
        { id: dto.accountId, label: 'Conta de origem', types: ['CUSTOMER', 'MERCHANT'] },
        {
          id: dto.destinationAccountId,
          label: 'Conta de destino',
          types: ['CUSTOMER', 'MERCHANT'],
        },
      ],
      keyOwner: dto.accountId,
      requestHash: hashRequest('PIX', destination, dto.amountCents, clientIpHash),
    };
    return this.create(operation, idempotencyKey, traceId);
  }

  deposit(dto: CreateDepositDto, idempotencyKey: string, traceId: string): Promise<CreateResult> {
    const operation: Operation = {
      transaction: {
        type: 'DEPOSIT',
        account_id: dto.accountId,
        counterparty_id: null,
        amount_cents: String(dto.amountCents),
        currency: dto.currency,
      },
      participants: [{ id: dto.accountId, label: 'Conta', types: ['CUSTOMER', 'MERCHANT'] }],
      keyOwner: dto.accountId,
      requestHash: hashRequest('DEPOSIT', dto.amountCents, dto.currency),
    };
    return this.create(operation, idempotencyKey, traceId);
  }

  /**
   * Devolve o valor inteiro de uma compra ou de um Pix já liquidado. Quem recebeu precisa ter
   * saldo para devolver, e o valor é reservado aqui, como em qualquer saída. O ledger lança o
   * espelho do lançamento original.
   *
   * Entre divisões, o estorno é feito na de quem recebeu, a partir da cópia da transação.
   */
  async refund(id: string, traceId: string): Promise<CreateResult> {
    return this.db.transaction(async (client) => {
      // A trava faz pedidos simultâneos de estorno da mesma transação esperarem uns pelos outros.
      const { rows } = await client.query<TransactionRow>(
        `SELECT ${COLUMNS} FROM transactions t WHERE t.id = $1 FOR UPDATE`,
        [id],
      );
      const original = rows[0];
      if (!original) throw notFound();
      if (original.type !== 'PURCHASE' && original.type !== 'PIX') {
        throw unprocessable('NOT_REFUNDABLE', 'Só compras e Pix podem ser estornados');
      }
      this.assertOwned(original.counterparty_id!);
      if (original.status === 'REFUNDED') {
        return { transaction: toView(await findRefund(client, id)), replayed: true };
      }
      if (original.status !== 'SETTLED') {
        throw new ConflictException({
          statusCode: 409,
          code: 'NOT_SETTLED',
          message: 'Só uma transação liquidada pode ser estornada',
        });
      }

      const payer = original.account_id;
      const receiver = original.counterparty_id!;
      const types: AccountType[] = ['CUSTOMER', 'MERCHANT'];
      await assertAccountsCanTransact(client, original.currency, [
        { id: receiver, label: 'A conta que devolve', types },
        { id: payer, label: 'A conta que recebe', types },
      ]);
      await holdFunds(client, receiver, await amountReceived(client, original));
      const refund = await insertTransaction(client, {
        id: randomUUID(),
        type: 'REFUND',
        account_id: receiver,
        counterparty_id: payer,
        original_transaction_id: id,
        amount_cents: original.amount_cents,
        currency: original.currency,
        status: 'APPROVED',
      });
      await client.query(
        `UPDATE transactions SET status = 'REFUNDED', updated_at = NOW()
          WHERE id = $1 AND created_at = $2`,
        [id, original.created_at],
      );
      await client.query(
        `INSERT INTO audit_logs (entity_type, entity_id, action, actor_id, old_state, new_state)
         VALUES ('TRANSACTION', $1, 'REFUNDED', 'transaction-api', '{"status": "SETTLED"}', $2)`,
        [id, { status: 'REFUNDED', refund_id: refund.id, trace_id: traceId }],
      );
      await this.announce(client, refund, null, traceId);
      return { transaction: toView(refund), replayed: false };
    });
  }

  async findById(id: string): Promise<TransactionView> {
    const { rows } = await this.db.query<TransactionRow>(
      `SELECT ${COLUMNS} FROM transactions t WHERE t.id = $1`,
      [id],
    );
    if (!rows[0]) throw notFound();
    return toView(rows[0]);
  }

  /** Reserva do saldo, transação, chave, auditoria e evento são confirmados juntos ou nenhum é. */
  private async create(
    { transaction, participants, keyOwner, requestHash }: Operation,
    idempotencyKey: string,
    traceId: string,
  ): Promise<CreateResult> {
    this.assertOwned(transaction.account_id);
    // Fora da transação SQL: a resposta de outra divisão não pode segurar travas daqui.
    if (transaction.counterparty_id) {
      await this.directory.refresh(transaction.counterparty_id.toLowerCase(), traceId);
    }
    return this.db.transaction(async (client) => {
      const previous = await findByKey(client, keyOwner, idempotencyKey);
      if (previous) return replay(previous, requestHash);

      await assertAccountsCanTransact(client, transaction.currency, participants);

      const id = randomUUID();
      const createdAt = await claimKey(client, keyOwner, idempotencyKey, requestHash, id);
      if (!createdAt) {
        // Outra requisição com a mesma chave foi confirmada entre a consulta e a inserção.
        const winner = await findByKey(client, keyOwner, idempotencyKey);
        return replay(winner!, requestHash);
      }

      // O depósito só traz dinheiro: não há o que reservar nem risco de gasto a avaliar.
      const isDeposit = transaction.type === 'DEPOSIT';
      if (!isDeposit) await holdFunds(client, transaction.account_id, transaction.amount_cents);
      const saved = await insertTransaction(client, {
        ...transaction,
        id,
        created_at: createdAt,
        status: isDeposit ? 'APPROVED' : 'PENDING',
      });
      await this.announce(client, saved, idempotencyKey, traceId);
      return { transaction: toView(saved), replayed: false };
    });
  }

  /** Audita a criação e avisa quem age em seguida: o Fraud Engine ou, já aprovada, o ledger. */
  private async announce(
    client: PoolClient,
    transaction: TransactionRow,
    idempotencyKey: string | null,
    traceId: string,
  ): Promise<void> {
    await client.query(
      `INSERT INTO audit_logs (entity_type, entity_id, action, actor_id, new_state)
       VALUES ('TRANSACTION', $1, 'CREATED', 'transaction-api', $2)`,
      [transaction.id, { status: transaction.status, trace_id: traceId }],
    );
    await this.outbox.enqueue(
      client,
      transaction.status === 'APPROVED'
        ? riskDecisionEvent({
            transaction,
            status: 'APPROVED',
            score: null,
            reasons: [],
            decidedBy: 'transaction-api',
            traceId,
          })
        : transactionEvent(TOPICS.created, 'TRANSACTION_CREATED', transaction, traceId, {
            idempotency_key: idempotencyKey,
            payment_token: transaction.payment_token,
            card_brand: transaction.card_brand,
            card_last4: transaction.card_last4,
            card_bin: transaction.card_bin,
            client_ip_hash: transaction.client_ip_hash,
          }),
    );
  }

  /** O gateway manda cada pedido à divisão certa; isto pega quem chamar a API errada direto. */
  private assertOwned(accountId: string): void {
    if (this.shard.owns(accountId)) return;
    throw new HttpException(
      {
        statusCode: HttpStatus.MISDIRECTED,
        code: 'WRONG_SHARD',
        message: `Esta conta é da divisão ${this.shard.shardOf(accountId)}`,
      },
      HttpStatus.MISDIRECTED,
    );
  }

  private hashIp(ip: string | undefined): string | null {
    if (!ip) return null;
    const secret = this.config.get('IP_HASH_SECRET', { infer: true });
    return createHmac('sha256', secret).update(ip).digest('hex');
  }
}

async function insertTransaction(
  client: PoolClient,
  row: NewTransaction & { id: string; status: string },
): Promise<TransactionRow> {
  // Sem created_at informado, vale o horário atual truncado; o motivo está em claimKey.
  const { rows } = await client.query<TransactionRow>(
    `INSERT INTO transactions AS t
       (id, type, account_id, counterparty_id, original_transaction_id, amount_cents, currency,
        payment_token, card_brand, card_last4, card_bin, client_ip_hash, status,
        created_at, updated_at)
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, at, at
       FROM (SELECT COALESCE($14, date_trunc('milliseconds', NOW())) AS at) moment
     RETURNING ${COLUMNS}`,
    [
      row.id,
      row.type,
      row.account_id,
      row.counterparty_id,
      row.original_transaction_id ?? null,
      row.amount_cents,
      row.currency,
      row.payment_token ?? null,
      row.card_brand ?? null,
      row.card_last4 ?? null,
      row.card_bin ?? null,
      row.client_ip_hash ?? null,
      row.status,
      row.created_at ?? null,
    ],
  );
  return rows[0]!;
}

async function findByKey(client: PoolClient, keyOwner: string, key: string) {
  const { rows } = await client.query<TransactionRow & { request_hash: string }>(
    `SELECT k.request_hash, ${COLUMNS}
       FROM idempotency_keys k
       JOIN transactions t ON t.id = k.transaction_id AND t.created_at = k.transaction_created_at
      WHERE k.account_id = $1 AND k.idempotency_key = $2`,
    [keyOwner, key],
  );
  return rows[0];
}

async function findRefund(client: PoolClient, originalId: string): Promise<TransactionRow> {
  const { rows } = await client.query<TransactionRow>(
    `SELECT ${COLUMNS} FROM transactions t WHERE t.original_transaction_id = $1`,
    [originalId],
  );
  return rows[0]!;
}

/** Quanto chegou de fato a quem recebeu: em uma compra, o valor menos a tarifa. */
async function amountReceived(client: PoolClient, transaction: TransactionRow): Promise<string> {
  const { rows } = await client.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount_cents), 0) AS amount FROM ledger_entries
      WHERE transaction_id = $1 AND account_id = $2 AND entry_type = 'CREDIT'`,
    [transaction.id, transaction.counterparty_id],
  );
  return rows[0]!.amount;
}

/**
 * Reserva a chave e devolve o created_at da transação, ou undefined se a chave já existir.
 * Diante de uma requisição simultânea com a mesma chave, o INSERT espera a outra terminar.
 *
 * O horário é truncado em milissegundos, a precisão do Date e do JSON. Ele faz parte da chave
 * primária: com os microssegundos do banco, um consumer que buscasse a transação pelo
 * created_at do evento não a encontraria.
 */
async function claimKey(
  client: PoolClient,
  keyOwner: string,
  key: string,
  requestHash: string,
  transactionId: string,
): Promise<Date | undefined> {
  const { rows } = await client.query<{ transaction_created_at: Date }>(
    `INSERT INTO idempotency_keys
       (account_id, idempotency_key, request_hash, transaction_id, transaction_created_at)
     VALUES ($1, $2, $3, $4, date_trunc('milliseconds', NOW()))
     ON CONFLICT DO NOTHING
     RETURNING transaction_created_at`,
    [keyOwner, key, requestHash, transactionId],
  );
  return rows[0]?.transaction_created_at;
}

function replay(
  previous: TransactionRow & { request_hash: string },
  requestHash: string,
): CreateResult {
  if (previous.request_hash !== requestHash) {
    throw unprocessable(
      'IDEMPOTENCY_KEY_REUSED',
      'Esta Idempotency-Key já foi usada com outros dados',
    );
  }
  return { transaction: toView(previous), replayed: true };
}

async function assertAccountsCanTransact(
  client: PoolClient,
  currency: string,
  participants: Participant[],
): Promise<void> {
  const { rows } = await client.query<{
    id: string;
    account_type: AccountType;
    status: string;
    currency: string;
  }>('SELECT id, account_type, status, currency FROM accounts WHERE id = ANY($1)', [
    participants.map(({ id }) => id),
  ]);

  for (const { id, label, types } of participants) {
    const account = rows.find((row) => row.id === id.toLowerCase());
    if (!account || !types.includes(account.account_type)) {
      throw unprocessable('ACCOUNT_NOT_FOUND', `${label} não encontrada`);
    }
    if (account.status !== 'ACTIVE') {
      throw unprocessable('ACCOUNT_NOT_ACTIVE', `${label} não está ativa`);
    }
    if (account.currency !== currency) {
      throw unprocessable('CURRENCY_MISMATCH', `${label} não opera em ${currency}`);
    }
  }
}

function notFound(): NotFoundException {
  return new NotFoundException('Transação não encontrada');
}

function unprocessable(code: string, message: string): UnprocessableEntityException {
  return new UnprocessableEntityException({ statusCode: 422, code, message });
}

/** Resumo do conteúdo do pedido, para detectar a mesma chave usada com dados diferentes. */
function hashRequest(...content: (string | number | null)[]): string {
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

function toView(row: TransactionRow): TransactionView {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    accountId: row.account_id,
    counterpartyId: row.counterparty_id,
    originalTransactionId: row.original_transaction_id,
    amountCents: Number(row.amount_cents),
    currency: row.currency,
    cardBrand: row.card_brand,
    cardLast4: row.card_last4,
    createdAt: row.created_at.toISOString(),
  };
}
