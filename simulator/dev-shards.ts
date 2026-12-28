// Banco dividido em duas partes para usar no computador, com o gateway e o painel do analista. É
// separado do `npm run dev`: tem as próprias portas e os próprios dados, que ficam guardados.
//
//   npm run dev:shards              sobe tudo; Ctrl+C encerra os serviços
//   npm run dev:shards -- --clean   apaga os dados deste ambiente
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  destroyEnvironment,
  type EnvironmentOptions,
  type ShardConnection,
  startEnvironment,
  startProcess,
} from './environment.ts';
import { shardOfAccount } from './load.ts';

const PANEL_PORT = '5174';
const OPTIONS: EnvironmentOptions = {
  project: 'payments-shards',
  ports: { postgres: 5451, kafka: 9492, kafkaUi: 8084, api: 4000 },
  shards: 2,
  databaseCpus: 1,
};

const { values: args } = parseArgs({ options: { clean: { type: 'boolean' } } });
if (args.clean) {
  destroyEnvironment(OPTIONS);
  console.log('Ambiente do banco dividido apagado.');
  process.exit(0);
}
process.on('SIGINT', () => process.exit(0)); // a saída derruba os serviços

console.log('Subindo o banco em 2 divisões...');
const environment = await startEnvironment(OPTIONS);
const accounts = await Promise.all(environment.shards.map(createDevAccounts));
// Sem conexões abertas, este programa continua no ar se você derrubar o banco de uma divisão.
await environment.close();
await startProcess(`${OPTIONS.project}-risk-panel`, {
  args: ['../node_modules/vite/bin/vite.js', 'preview', '--port', PANEL_PORT, '--strictPort'],
  cwd: 'risk-panel',
  env: { API_URL: environment.apiUrl },
  ready: 'Local',
});

console.log(`
  Painel do analista   http://127.0.0.1:${PANEL_PORT}   (os mesmos tokens do transaction-api/.env)
  API, pelo gateway    ${environment.apiUrl}
  Kafka UI             http://localhost:${OPTIONS.ports.kafkaUi}
`);
environment.shards.forEach(({ shard }, index) => {
  console.log(`  Divisão ${shard.id}: ${accounts[index]!.join(', ')}`);
});
console.log(`
  Para ver uma divisão cair e voltar:
    docker stop ${OPTIONS.project}-2-postgres-1
    docker start ${OPTIONS.project}-2-postgres-1`);
console.log('\nCtrl+C encerra. Os dados continuam guardados para a próxima vez.');

await environment.serviceStopped;
console.error('Um dos serviços caiu; veja simulator/logs');
process.exit(1);

/** Cria as contas de teste que são desta divisão e devolve o nome delas. */
async function createDevAccounts({ admin, shard }: ShardConnection): Promise<string[]> {
  const script = await readFile(new URL('../db/dev-accounts.sql', import.meta.url), 'utf8');
  // O script grava em `accounts`. Com uma tabela temporária de mesmo nome na frente, as contas
  // caem nela, e só as desta divisão passam para a tabela de verdade.
  await admin.query('CREATE TEMP TABLE accounts (LIKE public.accounts INCLUDING DEFAULTS)');
  await admin.query(script);
  await admin.query(
    `INSERT INTO public.accounts SELECT * FROM pg_temp.accounts
      WHERE ${shardOfAccount('id', shard)} = $1 ON CONFLICT DO NOTHING`,
    [shard.id],
  );
  await admin.query('DROP TABLE pg_temp.accounts');
  const { rows } = await admin.query<{ name: string }>(
    `SELECT external_ref AS name FROM accounts WHERE is_local AND external_ref LIKE 'dev-%' ORDER BY 1`,
  );
  return rows.map(({ name }) => name);
}
