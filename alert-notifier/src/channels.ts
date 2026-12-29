import { setTimeout as sleep } from 'node:timers/promises';
import type { Env } from './config.js';
import type { Notice } from './watch.js';

/** Para onde um aviso vai. Cada canal só diz como o pedido HTTP é montado. */
export interface Channel {
  /** Nome para o log. Nunca o endereço: no ntfy, o tópico faz o papel de senha. */
  name: string;
  request(notice: Notice): { url: string; headers: Record<string, string>; body: object };
}

/**
 * No ntfy, a prioridade decide como o celular avisa: a 5 vibra por mais tempo e aparece por cima
 * da tela, a 3 toca e vibra como uma notificação comum, e a 2 fica só na lista, sem som.
 */
const NTFY = {
  critical: { priority: 5, tag: 'rotating_light' },
  serious: { priority: 3, tag: 'warning' },
  resolved: { priority: 2, tag: 'heavy_check_mark' },
} as const;

/** O aplicativo ntfy no celular recebe o aviso mesmo com a tela bloqueada. */
export function ntfy(options: {
  url: string;
  topic: string;
  token: string;
  panelUrl: string;
}): Channel {
  const authorization: Record<string, string> = options.token
    ? { Authorization: `Bearer ${options.token}` }
    : {};
  return {
    name: 'ntfy',
    request: (notice) => ({
      // Em JSON, o pedido vai para a raiz do servidor e o tópico vai no corpo. Pelo endereço do
      // tópico, o título iria em um cabeçalho HTTP, que não aceita acentos.
      url: options.url,
      headers: authorization,
      body: {
        topic: options.topic,
        title: notice.title,
        message: notice.text,
        priority: NTFY[notice.urgency].priority,
        tags: [NTFY[notice.urgency].tag],
        ...(options.panelUrl && { click: options.panelUrl }),
      },
    }),
  };
}

/** O aviso inteiro em JSON, para um serviço de plantão ou um chat receberem do jeito deles. */
export function webhook(options: { url: string; panelUrl: string }): Channel {
  return {
    name: 'webhook',
    request: (notice) => ({
      url: options.url,
      headers: {},
      body: {
        ...notice,
        at: new Date(notice.at).toISOString(),
        ...(options.panelUrl && { panelUrl: options.panelUrl }),
      },
    }),
  };
}

type ChannelEnv = Pick<
  Env,
  'ALERT_CHANNEL' | 'NTFY_URL' | 'NTFY_TOPIC' | 'NTFY_TOKEN' | 'WEBHOOK_URL' | 'PANEL_URL'
>;

export function channelFor(env: ChannelEnv): Channel | null {
  if (env.ALERT_CHANNEL === 'ntfy') {
    return ntfy({
      url: env.NTFY_URL,
      topic: env.NTFY_TOPIC,
      token: env.NTFY_TOKEN,
      panelUrl: env.PANEL_URL,
    });
  }
  if (env.ALERT_CHANNEL === 'webhook') {
    return webhook({ url: env.WEBHOOK_URL, panelUrl: env.PANEL_URL });
  }
  return null;
}

/**
 * Entrega um aviso, com novas tentativas se o canal não responder. Falha com o motivo quando
 * nenhuma dá certo.
 */
export async function deliver(
  channel: Channel,
  notice: Notice,
  { attempts = 3, waitMs = 2_000, timeoutMs = 5_000 } = {},
): Promise<void> {
  const { url, headers, body } = channel.request(notice);
  let problem = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await sleep(waitMs * (attempt - 1));
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      await response.body?.cancel();
      if (response.ok) return;
      problem = `HTTP ${response.status}`;
      // Um pedido recusado por estar errado continua errado na tentativa seguinte.
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      problem = (error as Error).name === 'TimeoutError' ? 'sem resposta' : 'sem conexão';
    }
  }
  throw new Error(`o canal ${channel.name} não aceitou o aviso (${problem})`);
}
