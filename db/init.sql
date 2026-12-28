-- Schema do motor de pagamentos e detecção de fraude (PostgreSQL 16).
-- Executado uma única vez, quando o volume do banco é criado.
-- Para reexecutar: docker compose down -v && docker compose up -d

-- ============================================================================
-- 1. CONTAS (clientes, lojistas e contas internas da plataforma)
-- ============================================================================
CREATE TABLE accounts (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_ref  VARCHAR(64) NOT NULL UNIQUE,
    account_type  VARCHAR(32) NOT NULL
                  CHECK (account_type IN ('CUSTOMER', 'MERCHANT', 'PLATFORM_FEE', 'FRAUD_RESERVE',
                                          'BANK_CASH',     -- caixa: contrapartida dos depósitos
                                          'IN_TRANSIT')),  -- dinheiro entre divisões do banco
    currency      CHAR(3)     NOT NULL DEFAULT 'BRL',
    status        VARCHAR(16) NOT NULL DEFAULT 'ACTIVE'
                  CHECK (status IN ('ACTIVE', 'FROZEN', 'CLOSED')),
    -- FALSE: referência a uma conta de outra divisão do banco, sem saldo aqui. É o último dado
    -- que se teve dela; quem decide se ela pode receber é a divisão a que pertence.
    is_local      BOOLEAN     NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Saldo de clientes e lojistas. A fonte oficial é o ledger; esta tabela é o resultado já somado,
-- atualizado na mesma transação SQL do lançamento, para responder e travar em uma só linha:
--   disponível + reservado = créditos - débitos da conta no ledger
--
-- O valor de uma compra ou Pix é reservado na criação e só sai da conta na liquidação. Os CHECKs
-- são a última barreira: nem um erro de programação deixa uma conta negativa.
CREATE TABLE account_balances (
    account_id       UUID        PRIMARY KEY REFERENCES accounts (id),
    available_cents  BIGINT      NOT NULL DEFAULT 0 CHECK (available_cents >= 0),
    held_cents       BIGINT      NOT NULL DEFAULT 0 CHECK (held_cents >= 0),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 70);  -- espaço livre na página: a linha muda muito e nenhum índice muda junto

-- Contas internas ficam sem saldo aqui: toda compra soma na conta de tarifas, e uma única linha
-- faria todos os lançamentos esperarem uns pelos outros. O saldo delas é calculado no ledger.
CREATE FUNCTION open_account_balance() RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO account_balances (account_id) VALUES (NEW.id);
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_open_account_balance
    AFTER INSERT ON accounts
    FOR EACH ROW WHEN (NEW.is_local AND NEW.account_type IN ('CUSTOMER', 'MERCHANT'))
    EXECUTE FUNCTION open_account_balance();

-- ============================================================================
-- 2. TRANSAÇÕES (particionada por mês)
-- PCI DSS: nunca há PAN completo nem CVV aqui, só o token e metadados permitidos.
--
--   type       account_id          counterparty_id
--   PURCHASE   cliente que paga    lojista
--   PIX        conta de origem     conta de destino
--   DEPOSIT    conta que recebe    (nenhuma: o dinheiro vem de fora do banco)
--   REFUND     conta que devolve   conta que recebe de volta
--
-- Entre contas de divisões diferentes, a transação pertence à divisão de account_id. Depois de
-- debitada ela fica IN_TRANSIT até a outra divisão responder: SETTLED se o dinheiro entrou, ou
-- RETURNED se a conta não pôde receber e ele voltou. A outra divisão guarda uma cópia
-- (is_copy) do que recebeu, para o extrato e para um estorno.
-- ============================================================================
CREATE TABLE transactions (
    id              UUID         NOT NULL DEFAULT gen_random_uuid(),
    type            VARCHAR(16)  NOT NULL
                    CHECK (type IN ('PURCHASE', 'PIX', 'DEPOSIT', 'REFUND')),
    account_id      UUID         NOT NULL REFERENCES accounts (id),
    counterparty_id UUID         REFERENCES accounts (id),
    original_transaction_id UUID,  -- a transação que um REFUND desfaz
    amount_cents    BIGINT       NOT NULL CHECK (amount_cents > 0),
    currency        CHAR(3)      NOT NULL DEFAULT 'BRL',
    payment_token   VARCHAR(128),
    card_brand      VARCHAR(32),
    card_last4      CHAR(4)      CHECK (card_last4 ~ '^[0-9]{4}$'),
    card_bin        CHAR(6)      CHECK (card_bin ~ '^[0-9]{6}$'),
    status          VARCHAR(24)  NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN ('PENDING', 'APPROVED', 'FLAGGED', 'REJECTED', 'IN_TRANSIT',
                                      'SETTLED', 'RETURNED', 'REFUNDED')),
    is_copy         BOOLEAN      NOT NULL DEFAULT FALSE,
    risk_score      SMALLINT     CHECK (risk_score BETWEEN 0 AND 100),
    risk_reasons    JSONB        NOT NULL DEFAULT '[]'::jsonb,
    client_ip_hash  CHAR(64),    -- HMAC-SHA256 com chave secreta; hash simples de IP se quebra por força bruta
    created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    PRIMARY KEY (id, created_at),
    -- O token do cartão não sai da divisão do cliente.
    CONSTRAINT chk_tx_purchase_token
        CHECK ((type = 'PURCHASE' AND NOT is_copy) = (payment_token IS NOT NULL)),
    CONSTRAINT chk_tx_counterparty CHECK ((type = 'DEPOSIT') = (counterparty_id IS NULL)),
    CONSTRAINT chk_tx_refund_origin CHECK ((type = 'REFUND') = (original_transaction_id IS NOT NULL)),
    CONSTRAINT chk_tx_two_accounts CHECK (counterparty_id <> account_id)
) PARTITION BY RANGE (created_at);

-- Regra de velocidade: quantidade e valor por conta nos últimos minutos.
-- O INCLUDE permite filtrar e somar sem visitar a tabela.
CREATE INDEX idx_tx_account_created ON transactions (account_id, created_at DESC)
    INCLUDE (amount_cents, type);

-- Acha o estorno de uma transação.
CREATE INDEX idx_tx_refund_origin ON transactions (original_transaction_id)
    WHERE original_transaction_id IS NOT NULL;

-- Fila do analista de risco: contém apenas as transações suspeitas.
CREATE INDEX idx_tx_flagged_queue ON transactions (created_at DESC)
    WHERE status = 'FLAGGED';

-- Dinheiro entre divisões ainda sem resposta. Deve ficar quase vazio; se crescer, a outra divisão
-- está parada ou atrasada.
CREATE INDEX idx_tx_in_transit ON transactions (updated_at)
    WHERE status = 'IN_TRANSIT';

-- ============================================================================
-- 3. IDEMPOTÊNCIA DA API (evita cobrança duplicada)
-- Fica fora de transactions porque o PostgreSQL exige a coluna de partição em todo
-- índice único, e (chave, created_at) aceitaria a mesma chave em horários diferentes.
--
-- A API, na mesma transação SQL que grava em transactions, faz:
--   INSERT INTO idempotency_keys ... ON CONFLICT DO NOTHING
-- Se nada foi inserido, devolve a transação já existente. Se o request_hash for
-- diferente, a chave foi reutilizada com outro conteúdo: responder 422.
-- ============================================================================
CREATE TABLE idempotency_keys (
    -- Quem escolhe a chave: o lojista na compra, a conta de origem no Pix, a de destino no depósito.
    account_id              UUID         NOT NULL REFERENCES accounts (id),
    idempotency_key         VARCHAR(128) NOT NULL,
    request_hash            CHAR(64)     NOT NULL,
    transaction_id          UUID         NOT NULL,
    transaction_created_at  TIMESTAMPTZ  NOT NULL,  -- leva a busca direto à partição certa
    created_at              TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    PRIMARY KEY (account_id, idempotency_key)
);

-- ============================================================================
-- 4. LEDGER DE PARTIDAS DOBRADAS (somente inserção, particionado por mês)
-- Todas as linhas de um mesmo lançamento compartilham transaction_id e created_at.
-- ============================================================================
CREATE TABLE ledger_entries (
    id              UUID        NOT NULL DEFAULT gen_random_uuid(),
    transaction_id  UUID        NOT NULL,
    account_id      UUID        NOT NULL REFERENCES accounts (id),
    entry_type      VARCHAR(10) NOT NULL CHECK (entry_type IN ('DEBIT', 'CREDIT')),
    amount_cents    BIGINT      NOT NULL CHECK (amount_cents > 0),
    currency        CHAR(3)     NOT NULL DEFAULT 'BRL',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

-- Saldo e extrato por conta.
CREATE INDEX idx_ledger_account_created ON ledger_entries (account_id, created_at DESC)
    INCLUDE (entry_type, amount_cents);

-- Lançamentos de uma transação, para desfazê-los em um estorno.
CREATE INDEX idx_ledger_transaction ON ledger_entries (transaction_id, created_at);

-- Débitos e créditos precisam fechar por transação e moeda, em cada INSERT: todas as linhas de um
-- lançamento entram no mesmo comando. A conferência recebe de uma vez tudo o que o comando gravou
-- e soma em uma só passada. Feita linha por linha, ela custava mais que a própria gravação.
--
-- O gatilho fica na tabela principal e não vê uma gravação feita direto em uma partição. A
-- aplicação não tem permissão para isso.
CREATE FUNCTION check_ledger_balance() RETURNS TRIGGER AS $$
DECLARE
    v_wrong RECORD;
BEGIN
    SELECT transaction_id, currency,
           SUM(CASE entry_type WHEN 'DEBIT' THEN amount_cents ELSE -amount_cents END) AS diff
      INTO v_wrong
      FROM inserted
     GROUP BY transaction_id, created_at, currency
    HAVING SUM(CASE entry_type WHEN 'DEBIT' THEN amount_cents ELSE -amount_cents END) <> 0
     LIMIT 1;

    IF FOUND THEN
        RAISE EXCEPTION 'lançamento desequilibrado na transação %: diferença de % centavos (%)',
            v_wrong.transaction_id, v_wrong.diff, v_wrong.currency
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_balance
    AFTER INSERT ON ledger_entries
    REFERENCING NEW TABLE AS inserted
    FOR EACH STATEMENT EXECUTE FUNCTION check_ledger_balance();

-- ============================================================================
-- 5. OUTBOX (publicação confiável no Kafka)
-- Nenhum serviço publica direto no Kafka depois de gravar no banco: se ele caísse
-- entre as duas operações, o evento se perderia. O evento é gravado aqui na mesma
-- transação SQL da mudança de estado, e um relay o envia em seguida:
--
--   SELECT ... FROM outbox_events WHERE published_at IS NULL ORDER BY seq LIMIT 100;
--   -- publica no Kafka e, após a confirmação do broker, preenche published_at
--
-- Só um relay publica por vez (ele usa um advisory lock): com vários em paralelo, a ordem
-- por conta deixaria de ser garantida.
--
-- A revisão manual segue o mesmo caminho. Quando o analista decide, uma única transação:
--   1. UPDATE transactions SET status = 'APPROVED' ... WHERE status = 'FLAGGED'
--   2. INSERT INTO audit_logs (actor_id = analista)
--   3. INSERT INTO outbox_events (topic = payments.transactions.approved.v1)
-- Assim o ledger recebe a aprovação manual como qualquer outra. Na rejeição, a mesma transação
-- devolve o valor reservado ao saldo disponível.
-- ============================================================================
CREATE TABLE outbox_events (
    seq           BIGSERIAL    PRIMARY KEY,
    -- Sem índice de propósito: nada busca por event_id, e um índice de UUIDs aleatórios suja uma
    -- página diferente do disco a cada evento, o que derruba o ritmo com milhões de linhas.
    event_id      UUID         NOT NULL DEFAULT gen_random_uuid(),
    topic         VARCHAR(128) NOT NULL,
    destination_shard SMALLINT,  -- divisão que consome o evento; nulo: a mesma que o gravou
    message_key   VARCHAR(128) NOT NULL,
    event_type    VARCHAR(64)  NOT NULL,
    event_version VARCHAR(8)   NOT NULL DEFAULT '1.0',
    payload       JSONB        NOT NULL,
    trace_id      VARCHAR(64),
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    published_at  TIMESTAMPTZ
);

CREATE INDEX idx_outbox_pending ON outbox_events (seq) WHERE published_at IS NULL;

-- ============================================================================
-- 6. IDEMPOTÊNCIA DOS CONSUMERS KAFKA
-- O Kafka pode entregar a mesma mensagem mais de uma vez. Na mesma transação SQL da
-- regra de negócio, o consumer insere aqui com ON CONFLICT DO NOTHING; se nenhuma
-- linha entrou, o evento já foi processado e basta avançar o offset.
-- Ao limpar registros antigos, guarde mais que os 30 dias de retenção da DLQ.
-- ============================================================================
CREATE TABLE processed_events (
    consumer_group  VARCHAR(64)  NOT NULL,
    event_id        UUID         NOT NULL,
    topic           VARCHAR(128) NOT NULL,
    processed_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    PRIMARY KEY (consumer_group, event_id)
);

-- ============================================================================
-- 7. TRILHA DE AUDITORIA (somente inserção, particionada por mês)
-- ============================================================================
CREATE TABLE audit_logs (
    id           BIGSERIAL   NOT NULL,
    entity_type  VARCHAR(32) NOT NULL,
    entity_id    UUID        NOT NULL,
    action       VARCHAR(64) NOT NULL,
    actor_id     VARCHAR(64) NOT NULL,  -- serviço ou analista
    old_state    JSONB,
    new_state    JSONB,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE INDEX idx_audit_entity ON audit_logs (entity_type, entity_id, created_at);

-- ============================================================================
-- 8. IMUTABILIDADE DO LEDGER E DA AUDITORIA
-- Correções no ledger são feitas com um lançamento de estorno, nunca com UPDATE.
-- ============================================================================
CREATE FUNCTION prevent_modification() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION '% é somente inserção: % não permitido', TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_immutable
    BEFORE UPDATE OR DELETE ON ledger_entries
    FOR EACH ROW EXECUTE FUNCTION prevent_modification();

CREATE TRIGGER trg_audit_immutable
    BEFORE UPDATE OR DELETE ON audit_logs
    FOR EACH ROW EXECUTE FUNCTION prevent_modification();

-- ============================================================================
-- 9. PARTIÇÕES MENSAIS
-- Cria as partições que faltam, do mês atual até p_months_ahead meses à frente.
-- Pode ser chamada quantas vezes for preciso; agende uma execução mensal:
--   SELECT ensure_monthly_partitions('transactions', 12);
-- ============================================================================
CREATE FUNCTION ensure_monthly_partitions(p_parent TEXT, p_months_ahead INT)
RETURNS VOID AS $$
DECLARE
    v_first DATE := date_trunc('month', NOW() AT TIME ZONE 'UTC')::date;
    v_start DATE;
BEGIN
    FOR i IN 0..p_months_ahead LOOP
        v_start := (v_first + make_interval(months => i))::date;
        EXECUTE format(
            'CREATE TABLE IF NOT EXISTS %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
            p_parent || '_' || to_char(v_start, 'YYYY_MM'),
            p_parent,
            v_start::text || ' 00:00:00+00',
            (v_start + INTERVAL '1 month')::date::text || ' 00:00:00+00'
        );
    END LOOP;
END;
$$ LANGUAGE plpgsql;

SELECT ensure_monthly_partitions('transactions', 12);
SELECT ensure_monthly_partitions('ledger_entries', 12);
SELECT ensure_monthly_partitions('audit_logs', 12);

-- Rede de segurança: se a execução mensal for esquecida, as gravações caem aqui em vez
-- de falhar. Estas tabelas devem ficar vazias; monitore, porque o PostgreSQL recusa criar
-- a partição de um mês que já tenha linhas na partição padrão.
CREATE TABLE transactions_default   PARTITION OF transactions   DEFAULT;
CREATE TABLE ledger_entries_default PARTITION OF ledger_entries DEFAULT;
CREATE TABLE audit_logs_default     PARTITION OF audit_logs     DEFAULT;

-- ============================================================================
-- 10. USUÁRIO DA APLICAÇÃO (menor privilégio)
-- O NestJS conecta como payments_app, e não como postgres. O dono das tabelas poderia
-- desligar os triggers acima; este usuário não pode, e nem tem UPDATE ou DELETE no
-- ledger e na auditoria.
-- ============================================================================
\getenv app_db_password APP_DB_PASSWORD
CREATE ROLE payments_app LOGIN PASSWORD :'app_db_password';

GRANT USAGE ON SCHEMA public TO payments_app;
GRANT SELECT, INSERT, UPDATE ON accounts, account_balances, transactions TO payments_app;
GRANT SELECT, INSERT ON idempotency_keys, processed_events, ledger_entries, audit_logs TO payments_app;
GRANT SELECT, INSERT, UPDATE ON outbox_events TO payments_app;
GRANT USAGE ON SEQUENCE outbox_events_seq_seq, audit_logs_id_seq TO payments_app;
