// Banco dividido em duas partes para usar no computador, com o gateway e o painel do analista. É
// separado do `npm run dev`: tem as próprias portas e os próprios dados, que ficam guardados.
//
//   npm run dev:shards              sobe tudo; Ctrl+C encerra os serviços
//   npm run dev:shards -- --wifi    o mesmo, com o painel aberto para o celular na rede Wi-Fi
//   npm run dev:shards -- --clean   apaga os dados deste ambiente
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  destroyEnvironment,
  type EnvironmentOptions,
  PANEL_PORTS,
  type ShardConnection,
  startEnvironment,
  startPanel,
} from './environment.ts';
import { shardOfAccount } from './load.ts';

const OPTIONS: EnvironmentOptions = {
  project: 'payments-shards',
  ports: { postgres: 5451, kafka: 9492, kafkaUi: 8084, api: 4000 },
  shards: 2,
  databaseCpus: 1,
};

const { values: args } = parseArgs({
  options: { clean: { type: 'boolean' }, wifi: { type: 'boolean', default: false } },
});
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
const panel = await startPanel({
  name: OPTIONS.project,
  apiUrl: environment.apiUrl,
  port: PANEL_PORTS.shards,
  onWifi: args.wifi,
});

console.log(`
  Painel do analista   ${panel}   (os mesmos tokens do transaction-api/.env)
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
