# Contrapartida

[Português](README.md)

**An event-driven payments and fraud detection engine.** In double-entry bookkeeping, every debit has
its matching entry, or *contrapartida* in Portuguese. This project protects that rule even when a
service crashes halfway through a payment.

It simulates the core of a digital bank: card purchases, instant transfers (Pix), deposits, refunds,
risk analysis and a double-entry ledger, with services that talk through Kafka events.

**Stack:** Node.js, TypeScript, NestJS, Apache Kafka, PostgreSQL, React, Tailwind CSS and Docker.

Code comments and the risk panel are in Portuguese.

![Risk analyst panel, showing the queue of suspicious transactions and the details of one of them](docs/painel.png)

## How it works

```mermaid
flowchart LR
    client([Client]) -->|HTTP| api[Transaction API]
    api -->|created| fraud[Fraud Engine]
    fraud -->|approved| ledger[Ledger Service]
    fraud -->|flagged| review{{Manual review}}
    analyst([Analyst]) --> panel[React panel] --> review
    review -->|approved| ledger
    review -->|rejected| rejected([Rejected])
    ledger --> entries[(Double-entry ledger)]
```

1. The **Transaction API** holds the balance and saves the transaction and its event in the same SQL
   transaction.
2. The **Fraud Engine** checks three rules: high amount, too many transactions in a row and a high
   total within a few minutes. Whatever passes is approved; the rest goes to an analyst.
3. The **Ledger Service** posts the debit and the credits and updates the balances.
4. In the **risk panel**, the analyst sees which rule was broken and approves or rejects. The decision
   is stored with a name and a reason.
5. On the **live screen** of the same panel, whoever runs the bank sees whether transactions are
   settling on time, at which step they are waiting and what needs a person. It fits on a phone and
   alerts with sound and vibration when something stops.

![Live screen during a simulated day of banking at a reduced rate: 100% of transactions on time, the transactions-per-second chart and the queue at each step](docs/ao-vivo.png)

## Engineering decisions

| Problem | Solution | Where to look |
|---|---|---|
| The service crashes after writing to the database and before publishing to Kafka | Transactional outbox: the event is saved with the transaction and published afterwards | [`outbox-relay.ts`](transaction-api/src/outbox/outbox-relay.ts) |
| The client retries and pays twice | Mandatory `Idempotency-Key`; a retry returns the original transaction | [`transactions.service.ts`](transaction-api/src/transactions/transactions.service.ts) |
| Kafka delivers the same message more than once | The processed event is recorded in the same SQL transaction as the business rule | [`event-consumer.ts`](shared/src/event-consumer.ts) |
| One invalid message blocks the queue | The batch is retried one message at a time and only the faulty one goes to the DLQ. If the database is down, consumption pauses instead | [`event-consumer.ts`](shared/src/event-consumer.ts) |
| A bug creates or destroys money | PostgreSQL itself rejects unbalanced postings, negative balances and changes to the ledger or audit log | [`init.sql`](db/init.sql) |
| Card data leaks | The API only accepts tokens, with no field for the full card number or CVV. The IP is turned into an HMAC and never stored | [`create-transaction.dto.ts`](transaction-api/src/transactions/create-transaction.dto.ts) |
| A single database becomes the bottleneck | Accounts are split into 256 fixed groups, spread across shards, each with its own PostgreSQL | [`shards.ts`](shared/src/shards.ts) |
| A transfer spans two databases | Saga: each side balances against a money-in-transit account. If one side stops, the money waits and moves on later | [`transfers.service.ts`](ledger-service/src/transfers.service.ts) |
| Watching the bank live without slowing it down | The live screen reads the audit trail by `id` range, with no new index, and keeps the intervals that are already closed in memory | [`live.service.ts`](transaction-api/src/live/live.service.ts) |
| Measuring the Kafka queue crashed the process | On Windows, the Confluent client's `fetchOffsets` ends Node with a segmentation fault while the group coordinator is not answering. The queue is read by a consumer that never subscribes to the topic | [`kafka.ts`](shared/src/kafka.ts) |

## Measured results

Everything was measured on **one laptop** (Intel Core Ultra 7 258V, 32 GB), with synthetic data and all
services on the same machine. The numbers compare design decisions; they do not predict production.

**2 million transactions, no sharding**

- 4 million Kafka events, no messages in the DLQ and no wrong risk decisions.
- 1,983,710 approved payments, each posted exactly once, with debits equal to credits.
- 2,087 transactions per second through to the ledger.

**A full day of banking in 4 minutes**, with a payroll peak at 6 am and a shopping peak at lunchtime

| | 2 shards | 4 shards |
|---|---|---|
| Transactions | 276,838 | 276,763 |
| Crossed from one shard to another | 42% | 63% |
| End-of-day checks passed | 26 of 26 | 36 of 36 |
| Time to ledger at lunchtime (p95) | 2.4 s | 4.8 s |

Four shards were slower: the laptop CPU stayed above 90% for most of the day. The gain expected from
giving each shard its own machine has not been measured yet.

**Double-entry check:** replacing a per-row trigger with a per-statement trigger took the ledger from
2,561 to 3,074 transactions per second (+20%).

## Running it

You need Node.js 22.18 or later and Docker.

```bash
npm install
cp transaction-api/.env.example transaction-api/.env
cp fraud-engine/.env.example fraud-engine/.env
cp ledger-service/.env.example ledger-service/.env

docker compose up -d --wait postgres kafka kafka-ui
docker compose run --rm kafka-init
docker compose exec -T postgres psql -U postgres -d payments_db < db/dev-accounts.sql

npm run dev
```

The `<` redirect works in Bash and Git Bash, but not in PowerShell.

The panel runs at http://localhost:5173 (sample tokens are in `RISK_ANALYSTS`, in
`transaction-api/.env`), the API at http://localhost:3000 and Kafka UI at http://localhost:8081. The
live screen is at http://localhost:5173/#/ao-vivo.

```bash
npm run simulate                     # 1 million transactions
npm run simulate:day                 # a full day of banking in 4 minutes
npm run simulate:day -- --shards 2   # the same day, with the bank split in 2
npm test                             # 162 tests, against real PostgreSQL and Kafka containers
```

Some tests take down the database or Kafka on purpose to check recovery.

To follow the bank from a phone on the same Wi-Fi:

```bash
npm run dev:wifi                             # the development panel, visible on the Wi-Fi
npm run simulate:day -- --shards 2 --wifi    # the day of banking, to watch from a phone
```

The command prints the address to open on the phone. Only the panel is visible on the network, and it
only forwards the analyst's requests (`/v1/me`, `/v1/live` and `/v1/reviews`), which require the
token. The API stays reachable only from the computer itself. The connection is not encrypted: use it
on a trusted network only.

The screen's target is an internal one, 95% of transactions settled within 3 s. The time limit can be
changed in `SETTLE_TARGET_MS`.

**Alerts.** Each problem is logged with the time it started and the time it ended. A button makes
the screen call for attention, with sound and vibration, when a problem appears, gets worse or is
resolved. A metric that hovers around its limit does not turn into a stream of alerts: a problem has
to show up in two readings in a row to alert, and be gone for five to count as resolved.

Alerts only sound while the screen is open. With the phone locked, the browser pauses the page;
alerting in that case would need a notification service, which the project does not have.

<img src="docs/ao-vivo-celular.png" alt="The live screen on a phone: status, share on time and alerts" width="300"> <img src="docs/ao-vivo-alerta.png" alt="The same screen with Kafka paused on purpose: failing for 30 s, three alerts and the log with the time of each one" width="300">

In the second picture, Kafka was paused on purpose for half a minute while deposits kept coming. The
alert showed up in under 10 seconds, no deposit was rejected and all of them settled once Kafka was
back.

## Known limits

- Pix transfers happen between accounts of this bank. There is no integration with Brazil's instant
  payment system (SPI) or its key directory (DICT).
- The API does not authenticate customers; only risk analysts have tokens.
- Card data handling follows PCI DSS principles, but the project has not been certified.
- Fraud rules are fixed limits, with no machine learning.
- The local Kafka has a single broker and no replication.
- There is no tool to move account groups between shards.
- The live screen on a phone uses plain HTTP: it is meant for a home network, not for the internet.
- Alerts only sound while the screen is open. There is no notification when the phone is locked.
- The project has never run in production.

## About the development

Portfolio project built with AI assistance (Claude Code).

## License

[MIT](LICENSE). You may use, copy and modify the code, as long as the copyright notice is kept.
