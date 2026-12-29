import type { ConfigService } from '@nestjs/config';
import { afterEach, expect, it } from 'vitest';
import { type Env, validateEnv } from '../src/config.js';
import { Watcher } from '../src/watcher.js';
import { bank, fakeServer, KAFKA_DOWN } from './support.js';

const TOKEN = 'token-do-vigia-para-os-testes';
const TOPIC = 'banco-9f3c1a7e5b2d4c68';
type Fake = Awaited<ReturnType<typeof fakeServer>>;

const servers: Fake[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});
async function serve(answer: Parameters<typeof fakeServer>[0]): Promise<Fake> {
  const server = await fakeServer(answer);
  servers.push(server);
  return server;
}

function watcherFor(raw: Record<string, string>): Watcher {
  const env = validateEnv({ LIVE_TOKEN: TOKEN, ALERT_MIN_GAP_SECONDS: '0', ...raw });
  const config = { get: (name: keyof Env) => env[name] } as ConfigService<Env, true>;
  return new Watcher(config);
}

it('lê a tela com o próprio token e avisa o celular quando o Kafka cai', async () => {
  let queues = {};
  let reads = 0;
  const api = await serve(({ authorization }) =>
    authorization === `Bearer ${TOKEN}`
      ? { status: 200, body: bank(queues, ++reads * 2_000) }
      : { status: 401 },
  );
  const phone = await serve(() => ({ status: 200 }));
  const watcher = watcherFor({
    LIVE_URL: `${api.url}/v1/live`,
    ALERT_CHANNEL: 'ntfy',
    NTFY_URL: phone.url,
    NTFY_TOPIC: TOPIC,
    PANEL_URL: 'http://10.0.0.5:5175',
  });

  await watcher.tick();
  await watcher.tick();
  await watcher.delivered();
  expect(phone.received).toEqual([]);

  queues = KAFKA_DOWN;
  await watcher.tick();
  await watcher.tick();
  await watcher.delivered();
  expect(api.received.every(({ path }) => path === '/v1/live')).toBe(true);
  expect(phone.received.map(({ body }) => body)).toEqual([
    {
      topic: TOPIC,
      title: 'Kafka sem resposta',
      message:
        'O Kafka não responde. Os pagamentos continuam sendo aceitos e ficam guardados no banco até ele voltar.',
      priority: 5,
      tags: ['rotating_light'],
      click: 'http://10.0.0.5:5175/#/ao-vivo',
    },
  ]);

  queues = {};
  for (let reading = 0; reading < 5; reading++) await watcher.tick();
  await watcher.delivered();
  expect(phone.received[1]!.body).toMatchObject({
    title: 'Resolvido: Kafka sem resposta',
    priority: 2,
  });
});

it('se a API para de responder, avisa que ficou sem leitura', async () => {
  const api = await serve(() => ({ status: 200, body: bank() }));
  const pager = await serve(() => ({ status: 200 }));
  const watcher = watcherFor({
    LIVE_URL: `${api.url}/v1/live`,
    ALERT_CHANNEL: 'webhook',
    WEBHOOK_URL: `${pager.url}/avisos`,
  });

  await watcher.tick();
  await api.close();
  await watcher.tick();
  await watcher.tick();
  await watcher.delivered();

  expect(pager.received).toHaveLength(1);
  expect(pager.received[0]).toMatchObject({
    path: '/avisos',
    body: { urgency: 'critical', title: 'API sem resposta', open: ['API sem resposta'] },
  });
});

it('com o token recusado, o aviso diz que o motivo é o token', async () => {
  const api = await serve(() => ({ status: 401, body: { message: 'Token ausente ou inválido' } }));
  const pager = await serve(() => ({ status: 200 }));
  const watcher = watcherFor({
    LIVE_URL: `${api.url}/v1/live`,
    ALERT_CHANNEL: 'webhook',
    WEBHOOK_URL: pager.url,
  });

  await watcher.tick();
  await watcher.tick();
  await watcher.delivered();

  expect(pager.received[0]!.body).toMatchObject({
    title: 'API sem resposta',
    text: expect.stringContaining('(token recusado)'),
  });
});

it('sem canal configurado, só registra: nenhum pedido sai', async () => {
  const api = await serve(() => ({ status: 200, body: bank(KAFKA_DOWN) }));
  const watcher = watcherFor({ LIVE_URL: `${api.url}/v1/live` });

  await watcher.tick();
  await watcher.tick();
  await watcher.delivered();
  await expect(watcher.sendTest()).rejects.toThrow('Nenhum canal de avisos configurado');
});

it('o aviso de teste sai pelo canal configurado', async () => {
  const phone = await serve(() => ({ status: 200 }));
  const watcher = watcherFor({ ALERT_CHANNEL: 'ntfy', NTFY_URL: phone.url, NTFY_TOPIC: TOPIC });

  await watcher.sendTest();
  expect(phone.received[0]!.body).toMatchObject({
    topic: TOPIC,
    title: 'Teste do vigia de alertas',
    priority: 3,
  });
});

it('com ALERT_LANGUAGE=en, o celular recebe os avisos em inglês', async () => {
  const api = await serve(() => ({ status: 401 }));
  const phone = await serve(() => ({ status: 200 }));
  const watcher = watcherFor({
    LIVE_URL: `${api.url}/v1/live`,
    ALERT_CHANNEL: 'ntfy',
    ALERT_LANGUAGE: 'en',
    NTFY_URL: phone.url,
    NTFY_TOPIC: TOPIC,
  });

  await watcher.sendTest();
  await watcher.tick();
  await watcher.tick();
  await watcher.delivered();

  expect(phone.received.map(({ body }) => body)).toMatchObject([
    { title: 'Alert notifier test', priority: 3 },
    {
      title: 'API not responding',
      message: expect.stringContaining('(token refused)'),
      priority: 5,
    },
  ]);
});

it('os avisos saem em português quando o idioma não é dito, e só em idioma conhecido', () => {
  const language = (ALERT_LANGUAGE?: string) =>
    validateEnv({ LIVE_TOKEN: TOKEN, ALERT_LANGUAGE }).ALERT_LANGUAGE;
  expect(language()).toBe('pt');
  expect(language('en')).toBe('en');
  expect(() => language('fr')).toThrow('ALERT_LANGUAGE deve ser pt ou en');
});

it('completa o endereço do painel com a tela "Ao vivo"', () => {
  const panel = (PANEL_URL?: string) => validateEnv({ LIVE_TOKEN: TOKEN, PANEL_URL }).PANEL_URL;
  // No arquivo .env, o que vem depois de um # é comentário: o endereço chega sem o final.
  expect(panel('http://10.0.0.5:5175/')).toBe('http://10.0.0.5:5175/#/ao-vivo');
  expect(panel('http://10.0.0.5:5175')).toBe('http://10.0.0.5:5175/#/ao-vivo');
  expect(panel('https://banco.example/painel/')).toBe('https://banco.example/painel/#/ao-vivo');
  expect(panel('http://10.0.0.5:5175/#/ao-vivo')).toBe('http://10.0.0.5:5175/#/ao-vivo');
  expect(panel()).toBe('');
  expect(() => panel('painel do banco')).toThrow('PANEL_URL deve ser um endereço HTTP');
});

it('recusa subir com o canal ntfy sem tópico, ou com um tópico fácil de adivinhar', () => {
  const base = { LIVE_TOKEN: TOKEN, ALERT_CHANNEL: 'ntfy' };
  expect(() => validateEnv(base)).toThrow('NTFY_TOPIC é obrigatória');
  expect(() => validateEnv({ ...base, NTFY_TOPIC: 'banco' })).toThrow(
    'NTFY_TOPIC deve ter pelo menos 16 caracteres',
  );
  expect(() => validateEnv({ ...base, NTFY_TOPIC: 'um tópico com espaço e acento' })).toThrow(
    'NTFY_TOPIC tem caracteres que não são aceitos',
  );
  expect(() => validateEnv({ ...base, ALERT_CHANNEL: 'sms' })).toThrow(
    'ALERT_CHANNEL deve ser none ou ntfy ou webhook',
  );
  expect(() => validateEnv({ LIVE_TOKEN: TOKEN, ALERT_CHANNEL: 'webhook' })).toThrow(
    'WEBHOOK_URL deve ser um endereço HTTP',
  );
});
