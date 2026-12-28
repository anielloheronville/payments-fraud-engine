// Simulação de volume: milhões de operações passando pelo Kafka, da criação ao ledger.
//
//   npm run simulate                       1 milhão de operações
//   npm run simulate -- --count 5000000    outra quantidade
//   npm run simulate -- --shards 2         banco dividido em 2 (até 4) por grupos de contas
//   npm run simulate -- --clean            apaga o ambiente das simulações
//
// As divisões repartem entre si os 4 processadores da simulação. Para medir quanto se ganha ao
// acrescentar uma máquina, compare bancos do mesmo tamanho:
//
//   npm run simulate -- --shards 1 --database-cpus 2
//   npm run simulate -- --shards 2 --database-cpus 2
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { destroyEnvironment, simulationOptions, startEnvironment } from './environment.ts';
import { createAccounts, generateLoad, OPERATIONS_PER_SECOND } from './load.ts';
import { countInTransit, verifyTransfers } from './transfers.ts';
import {
  format,
  mergeChecks,
  mergeRows,
  printChecks,
  summarizeDecisions,
  summarizeLedger,
  verify,
} from './verify.ts';

const { values: args } = parseArgs({
  options: {
    count: { type: 'string', default: '1000000' },
    shards: { type: 'string', default: '1' },
    'database-cpus': { type: 'string' },
    clean: { type: 'boolean' },
  },
});
const options = simulationOptions(args);
if (args.clean) {
  destroyEnvironment(options);
  console.log('Ambiente das simulações apagado.');
  process.exit(0);
}
const count = Number(args.count);
if (!Number.isInteger(count) || count < 1) throw new Error('--count deve ser um inteiro positivo');

const divided = options.shards > 1 ? ` em ${options.shards} divisões` : '';
console.log(`Preparando um ambiente limpo para ${format(count)} operações${divided}...`);
destroyEnvironment(options);
const environment = await startEnvironment(options);
console.log(`Acompanhe na Kafka UI: http://localhost:${options.ports.kafkaUi}\n`);
const { shards } = environment;
const since = new Date(Date.now() - (count / OPERATIONS_PER_SECOND) * 1000);
// R$ 1 milhão por cliente: aqui interessa o ritmo, e nenhuma compra deve parar por falta de saldo.
await Promise.all(
  shards.map(({ admin, shard }) =>
    createAccounts(admin, shard, { before: since, balanceCents: 100_000_000 }),
  ),
);

/** Cada divisão gera a sua parte: as operações que os clientes dela pagam. */
const portions = shards.map(
  (_, index) =>
    Math.floor((count * (index + 1)) / shards.length) - Math.floor((count * index) / shards.length),
);
const startedAt = performance.now();
const elapsed = () => (performance.now() - startedAt) / 1000;
const generated = shards.map(() => 0);
let generatedIn = 0;
const loading = Promise.all(
  shards.map(({ loader, shard }, index) =>
    generateLoad(loader, shard, portions[index]!, since, (total) => {
      generated[index] = total;
      generatedIn = elapsed();
    }),
  ),
);
let loadError: unknown;
loading.catch((error: unknown) => (loadError = error));

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
let progress = await environment.progress();
const total = (field: keyof (typeof progress)[number]) => sum(progress.map((p) => p[field]));
let publishedIn = 0;
let decidedIn = 0;
let previous = { at: 0, decided: 0, settled: 0 };
let finished = false;
while (!finished) {
  await sleep(2_000);
  if (loadError) throw loadError;
  const current = await environment.progress();
  const now = elapsed();
  if (total('created') < count) publishedIn = now;
  if (total('decided') < count) decidedIn = now;
  progress = current;
  const decided = total('decided');
  const settled = total('settled');
  finished =
    decided >= count && settled >= total('approved') && (await countInTransit(shards)) === 0;

  if (now - previous.at >= 10 || finished) {
    const rate = (value: number, before: number) =>
      `${format(Math.round((value - before) / (now - previous.at)))}/s`;
    console.log(
      `${now.toFixed(0).padStart(5)} s | geradas ${format(sum(generated))} | no Kafka ${format(total('created'))}` +
        ` | decididas ${format(decided)} (${rate(decided, previous.decided)})` +
        ` | no ledger ${format(settled)} (${rate(settled, previous.settled)})`,
    );
    previous = { at: now, decided, settled };
  }
}
await loading;
const settledIn = elapsed();
environment.stopServices();

console.log('\nConferindo cada decisão...');
const checks = mergeChecks(
  await Promise.all(
    shards.map(({ admin }, index) =>
      verify(admin, { since, evaluated: portions[index]!, approvedOnArrival: 0 }, progress[index]!),
    ),
  ),
);
const perSecond = (seconds: number) => `${format(Math.round(count / seconds))}/s`;
const events = total('created') + total('decided') + total('transfers');
console.log(`\n${format(count)} operações, ${format(events)} eventos no Kafka`);
if (shards.length > 1) {
  console.log(`${format(total('transfers') / 2)} compras entre divisões diferentes`);
}
console.table({
  'Gravação no banco e no outbox': {
    segundos: Math.round(generatedIn),
    ritmo: perSecond(generatedIn),
  },
  'Publicação no Kafka': { segundos: Math.round(publishedIn), ritmo: perSecond(publishedIn) },
  'Decisão de risco publicada': { segundos: Math.round(decidedIn), ritmo: perSecond(decidedIn) },
  'Lançamento no ledger': { segundos: Math.round(settledIn), ritmo: perSecond(settledIn) },
});
const decisions = shards.map(({ admin }) => summarizeDecisions(admin, since));
console.table(mergeRows(await Promise.all(decisions), 'situação', 'regras'));
const movements = shards.map(({ admin }) => summarizeLedger(admin));
console.table(mergeRows(await Promise.all(movements), 'conta'));
const passed = printChecks([...checks, ...(await verifyTransfers(shards))]);

await environment.close();
process.exit(passed ? 0 : 1);
