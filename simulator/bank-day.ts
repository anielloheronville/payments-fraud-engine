// Simulação de um dia de banco: 24 horas comprimidas em alguns minutos, com o movimento subindo e
// descendo ao longo do dia, os salários às 6h, o pico do almoço e o fechamento depois da
// meia-noite.
//
//   npm run simulate:day                             24 horas em 4 minutos, 1.200 operações/s
//   npm run simulate:day -- --minutes 10 --rate 800  outra duração e outro ritmo médio
//   npm run simulate:day -- --shards 2               banco dividido em 2 (até 4) por grupos de contas
//   npm run simulate:day -- --wifi                   com a tela "Ao vivo" aberta para o celular
//   npm run simulate -- --clean                      apaga o ambiente das simulações
//
// O ritmo médio é o que se compara com um banco: 1.200 operações por segundo, mantidas por 24
// horas de verdade, seriam 104 milhões por dia.
import { once } from 'node:events';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  type BalanceLine,
  closeBooks,
  measureHours,
  summarizeMovement,
  verifyClosing,
} from './closing.ts';
import { type DayTotals, planDay, type Refundable, runDay } from './day-load.ts';
import {
  destroyEnvironment,
  PANEL_PORTS,
  simulationOptions,
  startEnvironment,
  startPanel,
} from './environment.ts';
import { createAccounts, CUSTOMERS } from './load.ts';
import { verifyTransfers } from './transfers.ts';
import {
  format,
  mergeChecks,
  mergeRows,
  printChecks,
  summarizeDecisions,
  verify,
} from './verify.ts';

const BALANCE_REQUEST_INTERVAL_MS = 100;
/** Acima disto, o ritmo dos picos já não é o que foi pedido. */
const MAX_GENERATOR_DELAY_MS = 1_000;
const money = (cents: number) =>
  (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const seconds = (ms: number | null) =>
  ms === null ? '-' : `${(ms / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s`;
const clock = (hour: number) => `${String(hour).padStart(2, '0')}h`;
const sum = (values: number[]) => values.reduce((result, value) => result + value, 0);

const { values: args } = parseArgs({
  options: {
    minutes: { type: 'string', default: '4' },
    rate: { type: 'string', default: '1200' },
    shards: { type: 'string', default: '1' },
    'database-cpus': { type: 'string' },
    wifi: { type: 'boolean', default: false },
  },
});
const minutes = Number(args.minutes);
const rate = Number(args.rate);
if (!(minutes > 0) || !(rate > 0)) throw new Error('--minutes e --rate devem ser positivos');
const options = simulationOptions(args);
const divided = options.shards > 1;

// O dia simulado é ontem, no horário de Brasília: todos os horários já passaram.
const yesterday = new Date(Date.now() - 24 * 3_600_000);
const date = yesterday.toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
const plan = planDay(new Date(`${date}T00:00:00-03:00`), minutes, rate, options.shards);
const hourMs = plan.durationMs / 24;

console.log(
  `Preparando um ambiente limpo para ${format(plan.payments * options.shards)} compras e Pix e ` +
    `${format(plan.salaries * options.shards)} salários em ${format(minutes)} min` +
    `${divided ? `, em ${options.shards} divisões` : ''}...`,
);
destroyEnvironment(options);
const environment = await startEnvironment(options);
console.log(`Acompanhe na Kafka UI: http://localhost:${options.ports.kafkaUi}\n`);
const { shards, apiUrl } = environment;
await Promise.all(
  shards.map(({ admin, shard }) =>
    createAccounts(admin, shard, { before: plan.start, balanceCents: 80_000, spread: 1 }),
  ),
);

// Clientes de todas as divisões: as contas das outras também existem em cada banco.
const { rows: customers } = await shards[0]!.admin.query<{ id: string }>(
  `SELECT id FROM accounts WHERE account_type = 'CUSTOMER' ORDER BY random() LIMIT 1000`,
);
if (args.wifi) {
  const panel = await startPanel({
    name: options.project,
    apiUrl,
    port: PANEL_PORTS.simulation,
    onWifi: true,
  });
  console.log(`Tela ao vivo, para o celular na mesma rede Wi-Fi: ${panel}/#/ao-vivo`);
  console.log('Entre com um dos tokens do transaction-api/.env.\n');
  // Dá tempo de abrir a tela antes de o dia começar. Sem terminal, segue direto.
  if (process.stdin.isTTY) {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    await terminal.question('Enter começa o dia. ');
    terminal.close();
  }
}

const { rows: now } = await shards[0]!.admin.query<{ at: Date }>('SELECT clock_timestamp() AS at');
const startedAt = performance.now();
const totals = shards.map((): DayTotals => ({
  accepted: 0,
  refused: 0,
  salaries: 0,
  refunds: 0,
  worstDelayMs: 0,
}));
const accepted = () => sum(totals.map((shard) => shard.accepted));
const refundable: Refundable = shards.map(() => []);
let loadError: unknown;
const loading = Promise.all(
  shards.map(({ loader, shard }, index) =>
    runDay(loader, shard, refundable, plan, startedAt, totals[index]!),
  ),
);
loading.catch((error: unknown) => (loadError = error));

// Enquanto o dia corre, clientes consultam o saldo pela API: é o que eles sentem em um pico.
const balanceRequests: Promise<{ hour: number; ms: number; ok: boolean }>[] = [];
const requesting = setInterval(() => {
  const customer = customers[balanceRequests.length % customers.length]!;
  balanceRequests.push(requestBalance(customer.id));
}, BALANCE_REQUEST_INTERVAL_MS);

async function requestBalance(accountId: string) {
  const sentAt = performance.now();
  const hour = Math.floor((sentAt - startedAt) / hourMs);
  const ok = await fetch(`${apiUrl}/v1/accounts/${accountId}/balance`)
    .then(async (response) => (await response.json()) && response.ok)
    .catch(() => false);
  return { hour, ms: performance.now() - sentAt, ok };
}

/** Operações gravadas que ainda não chegaram a quem recebe nem foram separadas para um analista. */
async function queueLength(): Promise<number> {
  const counts = shards.map(async ({ admin }) => {
    const { rows } = await admin.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM transactions
        WHERE status IN ('PENDING', 'APPROVED', 'IN_TRANSIT')`,
    );
    return rows[0]!.count;
  });
  return sum(await Promise.all(counts));
}

let printed = 0;
for (let hour = 0; hour < 24; hour += 1) {
  await sleep(Math.max(0, startedAt + (hour + 1) * hourMs - performance.now()));
  if (loadError) throw loadError;
  await environment.progress();
  const perSecond = Math.round(((accepted() - printed) / hourMs) * 1000);
  printed = accepted();
  const bar = '█'.repeat(Math.round((perSecond / rate) * 10));
  console.log(
    `${clock(hour)} ${format(perSecond).padStart(6)}/s | na fila ${format(await queueLength()).padStart(6)} | ${bar}`,
  );
}
await loading;
clearInterval(requesting);
const requests = await Promise.all(balanceRequests);

console.log('Meia-noite: esperando a fila acabar para fechar o dia...');
let progress = await environment.progress();
while (sum(progress.map(({ decided }) => decided)) < accepted() || (await queueLength()) > 0) {
  await sleep(500);
  progress = await environment.progress();
}
// Com a tela aberta no celular, os serviços ficam de pé até o Ctrl+C: sem a API, ela não teria
// de onde ler. O fechamento só consulta, e a fila já acabou.
if (!args.wifi) environment.stopServices();

console.log('Fechando o dia...\n');
const hours = await measureHours(shards, plan, now[0]!.at);
console.table(
  Object.fromEntries(
    hours.map(({ hour, operations, queue, medianMs, p95Ms, crossedP95Ms }) => {
      const times = requests.filter((request) => request.hour === hour).map(({ ms }) => ms);
      return [
        hour < 24 ? clock(hour) : 'depois',
        {
          operações: format(operations),
          'por segundo': format(Math.round((operations / hourMs) * 1000)),
          'maior fila': format(queue),
          'até o ledger (metade)': seconds(medianMs),
          'até o ledger (95%)': seconds(p95Ms),
          ...(divided && { 'entre divisões (95%)': seconds(crossedP95Ms) }),
          'saldo na API (95%)': times.length > 0 ? `${Math.round(percentile95(times))} ms` : '-',
        },
      ];
    }),
  ),
);

const TYPES: Record<string, string> = {
  PURCHASE: 'Compras',
  PIX: 'Pix',
  DEPOSIT: 'Salários',
  REFUND: 'Estornos',
};
const movement = mergeRows(
  await Promise.all(shards.map(({ admin }) => summarizeMovement(admin, plan))),
  'type',
);
console.table(
  Object.fromEntries(
    movement.map(({ type, count, cents, held, heldCents }) => [
      TYPES[type],
      {
        quantidade: format(count),
        valor: money(cents),
        'em análise': format(held),
        'valor em análise': money(heldCents),
      },
    ]),
  ),
);
const decisions = shards.map(({ admin }) => summarizeDecisions(admin, plan.start));
console.table(mergeRows(await Promise.all(decisions), 'situação', 'regras'));

const ACCOUNTS: [string, string][] = [
  ['CUSTOMER', 'Clientes'],
  ['MERCHANT', 'Lojas'],
  ['PLATFORM_FEE', 'Tarifas do banco'],
];
const books = await Promise.all(shards.map(({ admin }) => closeBooks(admin, plan)));
const bank = mergeRows(books, 'account');
const customersAndBank = ACCOUNTS.map(([type, name]) => {
  const line = bank.find(({ account }) => account === type);
  return { opening: 0, credits: 0, debits: 0, closing: 0, ...line, account: name };
});
const total = (field: Exclude<keyof BalanceLine, 'account'>) =>
  customersAndBank.reduce((sum, line) => sum + line[field], 0);
const totalLine: BalanceLine = {
  account: 'Total',
  opening: total('opening'),
  credits: total('credits'),
  debits: total('debits'),
  closing: total('closing'),
};
console.table(
  Object.fromEntries(
    [...customersAndBank, totalLine].map(({ account, opening, credits, debits, closing }) => [
      account,
      {
        'saldo da véspera': money(opening),
        entrou: money(credits),
        saiu: money(debits),
        'saldo do dia': money(closing),
      },
    ]),
  ),
);

const shardChecks = shards.map(async ({ admin }, index) => {
  const day = totals[index]!;
  const approvedOnArrival = day.salaries + day.refunds;
  const evaluated = day.accepted - approvedOnArrival;
  return [
    ...(await verify(admin, { since: plan.start, evaluated, approvedOnArrival }, progress[index]!)),
    ...(await verifyClosing(admin, plan, day, books[index]!)),
  ];
});
const checks = [
  ...mergeChecks(await Promise.all(shardChecks)),
  ...(await verifyTransfers(shards)),
  {
    name: 'Consultas de saldo respondidas pela API durante o dia',
    passed: requests.every(({ ok }) => ok),
    detail: `${format(requests.filter(({ ok }) => ok).length)} de ${format(requests.length)}`,
  },
];
const passed = printChecks(checks);
const worstDelayMs = Math.max(...totals.map((day) => day.worstDelayMs));
console.log(
  `\n${format(accepted())} operações de ${format(CUSTOMERS)} clientes; ` +
    `${format(sum(totals.map(({ refused }) => refused)))} recusadas por falta de saldo.` +
    `\nMaior atraso do próprio gerador: ${seconds(worstDelayMs)}.`,
);
if (divided) {
  const crossed = sum(progress.map(({ transfers }) => transfers)) / 2;
  console.log(`${format(crossed)} operações passaram de uma divisão para outra.`);
}
if (worstDelayMs > MAX_GENERATOR_DELAY_MS) {
  console.log(
    'ATENÇÃO: o gerador não acompanhou o ritmo pedido. As operações do pico foram gravadas depois ' +
      'da hora, e essa espera não aparece no tempo até o ledger.',
  );
}

await environment.close();
if (args.wifi) {
  console.log('\nA tela ao vivo continua no ar. Ctrl+C encerra.');
  await once(process, 'SIGINT');
}
process.exit(passed ? 0 : 1);

function percentile95(values: number[]): number {
  return values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;
}
