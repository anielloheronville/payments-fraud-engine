// Abre o painel do `npm run dev` para o celular, na rede Wi-Fi. A API continua atendendo só neste
// computador: o celular fala com o painel, que repassa as chamadas.
//
//   npm run dev        em um terminal
//   npm run dev:wifi   em outro; Ctrl+C fecha o acesso pela rede
import { once } from 'node:events';
import { PANEL_PORTS, startPanel } from './environment.ts';

const API_URL = process.env.API_URL ?? 'http://127.0.0.1:3000';

const answering = await fetch(`${API_URL}/health`).then(
  ({ ok }) => ok,
  () => false,
);
if (!answering) {
  console.error(`A API não responde em ${API_URL}. Rode "npm run dev" em outro terminal.`);
  process.exit(1);
}

const panel = await startPanel({
  name: 'dev-wifi',
  apiUrl: API_URL,
  port: PANEL_PORTS.devOnWifi,
  onWifi: true,
});
console.log(`
  No celular, na mesma rede Wi-Fi:   ${panel}/#/ao-vivo
  Entre com um dos tokens do transaction-api/.env.

  Use só em uma rede de confiança, como a de casa: o token viaja sem criptografia.
  Ctrl+C fecha o acesso pela rede.`);

await once(process, 'SIGINT');
process.exit(0);
