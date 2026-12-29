import { afterEach, expect, it } from 'vitest';
import { deliver, ntfy, webhook } from '../src/channels.js';
import type { Notice } from '../src/watch.js';
import { fakeServer } from './support.js';

const notice: Notice = {
  at: Date.UTC(2026, 0, 1, 12),
  urgency: 'critical',
  title: 'Liquidação parada',
  text: 'Nada foi liquidado há 20 s, e há 129 eventos esperando.',
  items: [
    {
      kind: 'opened',
      key: 'stalled',
      title: 'Liquidação parada',
      level: 'critical',
      text: 'Nada foi liquidado há 20 s, e há 129 eventos esperando.',
    },
  ],
  open: ['Liquidação parada'],
};
const TOPIC = 'banco-9f3c1a7e5b2d4c68';
const PANEL = 'http://10.0.0.5:5175/#/ao-vivo';

let server: Awaited<ReturnType<typeof fakeServer>>;
afterEach(() => server?.close());

it('no ntfy, o crítico vai com a prioridade mais alta e abre a tela ao tocar', () => {
  const channel = ntfy({ url: 'https://ntfy.example/', topic: TOPIC, token: '', panelUrl: PANEL });
  expect(channel.request(notice)).toEqual({
    url: 'https://ntfy.example/',
    headers: {},
    body: {
      topic: TOPIC,
      title: 'Liquidação parada',
      message: 'Nada foi liquidado há 20 s, e há 129 eventos esperando.',
      priority: 5,
      tags: ['rotating_light'],
      click: PANEL,
    },
  });
});

it('no ntfy, o resolvido não toca, e o token só vai quando existe', () => {
  const open = ntfy({ url: 'https://ntfy.example/', topic: TOPIC, token: '', panelUrl: '' });
  const closed = ntfy({
    ...open,
    url: 'https://ntfy.example/',
    topic: TOPIC,
    token: 'tk_abc',
    panelUrl: '',
  });
  const resolved: Notice = {
    ...notice,
    urgency: 'resolved',
    title: 'Resolvido: Liquidação parada',
  };

  expect(open.request(resolved).body).toEqual({
    topic: TOPIC,
    title: 'Resolvido: Liquidação parada',
    message: notice.text,
    priority: 2,
    tags: ['heavy_check_mark'],
  });
  expect(open.request({ ...notice, urgency: 'serious' }).body).toMatchObject({
    priority: 3,
    tags: ['warning'],
  });
  expect(closed.request(resolved).headers).toEqual({ Authorization: 'Bearer tk_abc' });
});

it('o webhook recebe o aviso inteiro, com a hora por extenso', () => {
  const channel = webhook({ url: 'https://plantao.example/avisos', panelUrl: PANEL });
  expect(channel.request(notice)).toEqual({
    url: 'https://plantao.example/avisos',
    headers: {},
    body: { ...notice, at: '2026-01-01T12:00:00.000Z', panelUrl: PANEL },
  });
});

it('entrega com acentos e com o token no cabeçalho', async () => {
  server = await fakeServer(() => ({ status: 200 }));
  const channel = ntfy({ url: server.url, topic: TOPIC, token: 'tk_abc', panelUrl: '' });
  await deliver(channel, notice);

  expect(server.received).toEqual([
    {
      path: '/',
      authorization: 'Bearer tk_abc',
      body: expect.objectContaining({ topic: TOPIC, title: 'Liquidação parada', priority: 5 }),
    },
  ]);
});

it('tenta de novo quando o canal falha e entrega na tentativa seguinte', async () => {
  let calls = 0;
  server = await fakeServer(() => ({ status: ++calls < 3 ? 503 : 200 }));
  await deliver(webhook({ url: server.url, panelUrl: '' }), notice, { waitMs: 10 });
  expect(server.received).toHaveLength(3);
});

it('desiste depois das tentativas e diz o motivo, sem mostrar o endereço', async () => {
  server = await fakeServer(() => ({ status: 503 }));
  const channel = ntfy({ url: server.url, topic: TOPIC, token: '', panelUrl: '' });
  const failure = deliver(channel, notice, { attempts: 2, waitMs: 10 });

  await expect(failure).rejects.toThrow('o canal ntfy não aceitou o aviso (HTTP 503)');
  await expect(failure).rejects.not.toThrow(TOPIC);
  expect(server.received).toHaveLength(2);
});

it('não repete um pedido que o canal recusou por estar errado', async () => {
  server = await fakeServer(() => ({ status: 400 }));
  const failure = deliver(webhook({ url: server.url, panelUrl: '' }), notice, { waitMs: 10 });

  await expect(failure).rejects.toThrow('HTTP 400');
  expect(server.received).toHaveLength(1);
});

it('sem ninguém atendendo no endereço, falha com "sem conexão"', async () => {
  server = await fakeServer(() => ({ status: 200 }));
  const { url } = server;
  await server.close();
  const failure = deliver(webhook({ url, panelUrl: '' }), notice, { attempts: 2, waitMs: 10 });

  await expect(failure).rejects.toThrow('sem conexão');
});
