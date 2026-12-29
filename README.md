# Contrapartida

[English](README.en.md)

**Motor de pagamentos e detecção de fraude orientado a eventos.** Na contabilidade, todo débito tem a
sua contrapartida: é a regra que este projeto protege, mesmo quando um serviço cai no meio do caminho.

É a simulação do núcleo de um banco digital: compras com cartão, Pix, depósitos, estornos, análise de
risco e contabilidade em partidas dobradas, com serviços que conversam por eventos no Kafka.

**Stack:** Node.js, TypeScript, NestJS, Apache Kafka, PostgreSQL, React, Tailwind CSS e Docker.

![Painel do analista de risco, com a fila de transações suspeitas e o detalhe de uma delas](docs/painel.png)

## Como funciona

```mermaid
flowchart LR
    client([Cliente]) -->|HTTP| api[Transaction API]
    api -->|created| fraud[Fraud Engine]
    fraud -->|approved| ledger[Ledger Service]
    fraud -->|flagged| review{{Revisão manual}}
    analyst([Analista]) --> panel[Painel React] --> review
    review -->|approved| ledger
    review -->|rejected| rejected([Recusada])
    ledger --> entries[(Partidas dobradas)]
```

1. A **Transaction API** reserva o saldo e grava a transação e o evento na mesma transação SQL.
2. O **Fraud Engine** avalia três regras: valor alto, muitas transações seguidas e total alto em
   poucos minutos. O que passa é aprovado; o resto vai para um analista.
3. O **Ledger Service** lança o débito e os créditos e atualiza os saldos.
4. No **painel de risco**, o analista vê qual regra foi violada e aprova ou recusa. A decisão fica
   registrada com o nome e o motivo.
5. Na tela **Ao vivo** do mesmo painel, quem opera o banco vê se as operações estão sendo liquidadas
   no prazo, em qual etapa elas esperam e o que depende de uma pessoa. Ela cabe no celular e avisa
   com som e vibração quando algo para.
6. O **vigia de alertas** acompanha a mesma situação fora da API e manda o aviso para o celular de
   quem está de plantão, mesmo com a tela bloqueada.

![Tela ao vivo durante um dia de banco simulado em ritmo reduzido: 100% das operações no prazo, o gráfico de operações por segundo e a fila de cada etapa](docs/ao-vivo.png)

## Decisões de engenharia

| Problema | Solução | Onde ver |
|---|---|---|
| O serviço cai depois de gravar no banco e antes de publicar no Kafka | Transactional outbox: o evento é gravado junto com a transação e publicado em seguida | [`outbox-relay.ts`](transaction-api/src/outbox/outbox-relay.ts) |
| O cliente repete o pedido e paga duas vezes | `Idempotency-Key` obrigatória; a repetição devolve a transação original | [`transactions.service.ts`](transaction-api/src/transactions/transactions.service.ts) |
| O Kafka entrega a mesma mensagem mais de uma vez | O evento processado é registrado na transação SQL da regra de negócio | [`event-consumer.ts`](shared/src/event-consumer.ts) |
| Uma mensagem inválida trava a fila | O lote é refeito uma a uma e só a mensagem com problema vai para a DLQ. Banco fora do ar pausa o consumo, sem usar a DLQ | [`event-consumer.ts`](shared/src/event-consumer.ts) |
| Dinheiro criado ou perdido por erro de código | O próprio PostgreSQL recusa lançamento desequilibrado, saldo negativo e alteração no ledger ou na auditoria | [`init.sql`](db/init.sql) |
| Vazamento de dados de cartão | A API só aceita token, sem campo para número completo ou CVV. O IP vira HMAC e não é gravado | [`create-transaction.dto.ts`](transaction-api/src/transactions/create-transaction.dto.ts) |
| Um único banco de dados vira o limite | Contas separadas em 256 grupos fixos, distribuídos entre divisões (shards), cada uma com seu PostgreSQL | [`shards.ts`](shared/src/shards.ts) |
| Transferência entre dois bancos de dados | Saga: cada lado fecha contra uma conta de dinheiro em trânsito. Se um para, o dinheiro espera e segue depois | [`transfers.service.ts`](ledger-service/src/transfers.service.ts) |
| Acompanhar o banco ao vivo sem pesar nele | A tela lê a trilha de auditoria por faixa de `id`, sem índice novo, e guarda em memória os intervalos já fechados | [`live.service.ts`](transaction-api/src/live/live.service.ts) |
| Avisar quem está de plantão com o celular bloqueado, ou com a API fora do ar | Um vigia fora da API lê a tela ao vivo com um token só de leitura, aplica as mesmas regras de alerta do painel, de um código só, e manda o aviso por um serviço de notificações | [`watch.ts`](alert-notifier/src/watch.ts) |
| Medir a fila do Kafka derrubava o processo | No Windows, `fetchOffsets` do cliente da Confluent encerra o Node com falha de segmentação enquanto o coordenador do grupo não responde. A fila é lida por um consumidor que nunca assina o tópico | [`kafka.ts`](shared/src/kafka.ts) |

## Resultados medidos

Tudo foi medido em **um notebook** (Intel Core Ultra 7 258V, 32 GB), com dados sintéticos e todos os
serviços na mesma máquina. Os números servem para comparar decisões, não para prever produção.

**Carga de 2 milhões de operações, sem divisão**

- 4 milhões de eventos no Kafka, nenhuma mensagem na DLQ e nenhuma decisão de risco errada.
- 1.983.710 pagamentos aprovados, todos lançados uma única vez, com débitos iguais aos créditos.
- 2.087 operações por segundo até o ledger.

**Um dia de banco em 4 minutos**, com pico de salários às 6h e de compras no almoço

| | 2 divisões | 4 divisões |
|---|---|---|
| Operações | 276.838 | 276.763 |
| Passaram de uma divisão para outra | 42% | 63% |
| Conferências do fechamento | 26 de 26 | 36 de 36 |
| Até o ledger no almoço (p95) | 2,4 s | 4,8 s |

Com 4 divisões o tempo piorou: o processador do notebook ficou acima de 90% na maior parte do dia. O
ganho esperado com cada divisão em sua própria máquina ainda não foi medido.

**Conferência das partidas dobradas:** trocar o gatilho por linha por um gatilho por comando levou o
ledger de 2.561 para 3.074 operações por segundo (+20%).

## Como rodar

Requisitos: Node.js 22.18 ou mais novo e Docker.

```bash
npm install
cp transaction-api/.env.example transaction-api/.env
cp fraud-engine/.env.example fraud-engine/.env
cp ledger-service/.env.example ledger-service/.env
cp alert-notifier/.env.example alert-notifier/.env

docker compose up -d --wait postgres kafka kafka-ui
docker compose run --rm kafka-init
docker compose exec -T postgres psql -U postgres -d payments_db < db/dev-accounts.sql

npm run dev
```

O comando `<` funciona no Bash e no Git Bash, mas não no PowerShell.

| Endereço | O que é |
|---|---|
| http://localhost:5173 | Painel do analista. O token de exemplo está em `RISK_ANALYSTS`, no `transaction-api/.env` |
| http://localhost:5173/#/ao-vivo | Tela ao vivo, no mesmo painel |
| http://localhost:3000 | Transaction API |
| http://localhost:8081 | Kafka UI |

O painel abre em português ou em inglês, conforme o idioma do navegador. O botão PT / EN, no
cabeçalho, troca na hora, e `?lang=en` no endereço abre direto em inglês.

Um depósito, um Pix e o saldo:

```bash
curl -X POST http://localhost:3000/v1/deposits \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: deposito-1' \
  -d '{"accountId":"550e8400-e29b-41d4-a716-446655440000","amountCents":1000000}'

curl -X POST http://localhost:3000/v1/pix \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: pix-1' \
  -d '{"accountId":"550e8400-e29b-41d4-a716-446655440000","destinationAccountId":"550e8400-e29b-41d4-a716-446655440002","amountCents":2500}'

curl http://localhost:3000/v1/accounts/550e8400-e29b-41d4-a716-446655440000/balance
```

Um Pix acima de R$ 5.000,00 cai na fila do analista.

### Simulações e banco dividido

```bash
npm run simulate                       # 1 milhão de operações
npm run simulate:day                   # um dia de banco em 4 minutos
npm run simulate:day -- --shards 2     # o mesmo dia, com o banco dividido em 2
npm run simulate -- --clean            # apaga o ambiente das simulações
npm run dev:shards                     # 2 divisões, com gateway e painel em http://localhost:5174
```

### Tela ao vivo no celular

```bash
npm run dev:wifi                             # o painel de desenvolvimento, visível no Wi-Fi
npm run simulate:day -- --shards 2 --wifi    # o dia de banco, para acompanhar pelo celular
```

O comando mostra o endereço para abrir no celular, que precisa estar no mesmo Wi-Fi. Só o painel fica
visível na rede, e ele só repassa as consultas do analista (`/v1/me`, `/v1/live` e `/v1/reviews`), que
pedem o token. A API continua acessível apenas no próprio computador. A conexão não é criptografada:
use só em uma rede de confiança.

A meta da tela é interna, 95% das operações liquidadas em até 3 s. O prazo pode ser trocado em
`SETTLE_TARGET_MS`.

**Alertas.** Cada problema fica registrado com a hora em que começou e a hora em que acabou. O botão
"Avisar com som e vibração" faz a tela chamar a atenção quando um problema aparece, piora ou é
resolvido. Um indicador que oscila em torno do limite não vira uma sequência de avisos: o problema
precisa aparecer em duas leituras seguidas para avisar e sumir de cinco para ser dado como resolvido.

Os avisos da tela tocam com ela aberta. Com o celular bloqueado, o navegador pausa a página, e quem
avisa é o vigia de alertas, descrito mais abaixo.

<img src="docs/ao-vivo-celular.png" alt="A tela ao vivo no celular: situação, percentual no prazo e alertas" width="300"> <img src="docs/ao-vivo-alerta.png" alt="A mesma tela com o Kafka pausado de propósito: com falha há 30 s, três alertas e o registro com a hora de cada um" width="300">

Na segunda foto, o Kafka foi pausado de propósito por meio minuto, com depósitos chegando. O alerta
apareceu em menos de 10 segundos, nenhum depósito foi recusado e todos foram liquidados depois que
o Kafka voltou.

### Alertas com o celular bloqueado

O **vigia de alertas** (`alert-notifier`) é um serviço à parte:

- Lê a situação do banco a cada 2 s, pela mesma rota da tela "Ao vivo". O token dele, cadastrado
  em `LIVE_READERS`, só serve para essa leitura: com ele não dá para ver nem decidir uma revisão.
- Aplica as mesmas regras de alerta do painel. O código é um só, em
  [`live-status.ts`](shared/src/live-status.ts) e [`alert-log.ts`](shared/src/alert-log.ts).
- Roda fora da API de propósito: se a API cair, é ele quem avisa.
- Manda o aviso por um canal: o aplicativo [ntfy](https://ntfy.sh) no celular, que avisa com a tela
  bloqueada, ou um webhook, para um serviço de plantão.

O primeiro aviso de um problema sai na hora. O que mudar nos 15 s seguintes chega junto, em um aviso
só; um problema crítico só espera se o aviso anterior já era urgente. Um problema crítico que
continua aberto é lembrado a cada 5 minutos. No ntfy, o crítico vai com a prioridade mais alta, e o
resolvido chega sem som. Os avisos saem em português; com `ALERT_LANGUAGE=en`, em inglês.

Para ligar no celular:

1. Instale o aplicativo ntfy e assine um tópico com um nome longo e aleatório. O nome faz o papel
   de senha: quem o souber lê os avisos.
2. No `alert-notifier/.env`, defina `ALERT_CHANNEL=ntfy` e `NTFY_TOPIC` com esse nome.
3. Mande um aviso de teste e ligue o vigia:

```bash
npm run alerts:test     # um aviso de teste para o celular
npm run start:alerts    # o vigia, em outro terminal, com o `npm run dev` no ar
```

Para o toque na notificação abrir a tela "Ao vivo", defina também `PANEL_URL` com o endereço do
painel que o celular alcança: na rede local, o que o `npm run dev:wifi` mostra. A tela abre em uma
aba nova e pede o token do analista, porque o painel não guarda o login no aparelho.

Sem canal configurado, o vigia só registra os alertas no próprio log. Com o banco dividido, aponte
`LIVE_URL` para o gateway.

No ensaio, o Kafka foi pausado por 35 s com depósitos chegando, e um servidor local fez o papel do
ntfy. O primeiro aviso urgente saiu 4 s depois da pausa. Em dois minutos foram seis avisos, três
deles urgentes, e o último dizia "Nenhum alerta aberto". Os 620 depósitos foram aceitos e
liquidados. Em outro teste, já com o ntfy.sh, o aviso urgente chegou ao serviço 6 s depois da pausa
do Kafka.

## Testes

```bash
npm test
npm run typecheck
npm run lint
```

São 203 testes. Os de integração usam PostgreSQL e Kafka de verdade, em containers próprios, e parte
deles derruba o banco ou o Kafka de propósito para conferir a recuperação.

## Limites conhecidos

- O Pix acontece entre contas deste banco. Não há integração com o SPI nem com o DICT.
- A API não autentica clientes; só o analista de risco tem token.
- O cuidado com dados de cartão segue princípios do PCI DSS, mas o projeto não passou por
  certificação.
- As regras de fraude são limites fixos, sem aprendizado de máquina.
- O Kafka local tem um só broker, sem replicação.
- Não há ferramenta para mover grupos de contas entre divisões.
- A tela ao vivo no celular usa HTTP sem criptografia: serve para a rede de casa, não para a internet.
- O aviso com o celular bloqueado passa por um serviço externo de notificações. No ntfy.sh, quem
  souber o nome do tópico lê os avisos; em um banco, o canal seria um serviço de plantão com conta
  própria, pelo webhook.
- O vigia de alertas é uma instância só e guarda o que sabe na memória. Se ele parar, ninguém avisa;
  ao voltar, ele avisa de novo dos problemas que encontrar abertos.
- O projeto nunca rodou em produção.

## Sobre o desenvolvimento

Projeto de portfólio desenvolvido com apoio de IA (Claude Code).

## Licença

[MIT](LICENSE). Pode usar, copiar e modificar o código, mantendo o aviso de autoria.
