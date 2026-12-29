import type { AlertEvent } from '@payments/shared/alerts';

let audio: AudioContext | undefined;

/** A notificação do sistema só existe em página segura: HTTPS ou o próprio computador. */
const canNotify = () => window.isSecureContext && 'Notification' in window;

/**
 * Libera o som. Precisa vir de um toque: o navegador só deixa uma página tocar depois de um gesto
 * de quem a usa.
 */
export async function enableSignals(): Promise<void> {
  audio ??= new AudioContext();
  await audio.resume();
  if (canNotify() && Notification.permission === 'default') {
    await Notification.requestPermission().catch(() => undefined);
  }
}

function beep(frequencies: number[]): void {
  if (audio?.state !== 'running') return;
  for (const [index, frequency] of frequencies.entries()) {
    const start = audio.currentTime + index * 0.28;
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    oscillator.frequency.value = frequency;
    // Sobe e desce em rampa: ligar e desligar de uma vez soa como um estalo.
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.4, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.22);
    oscillator.connect(gain).connect(audio.destination);
    oscillator.start(start);
    oscillator.stop(start + 0.24);
  }
}

/** O som de teste, para quem acabou de ligar os alertas saber que vai ouvir. */
export const testSignal = () => beep([660, 880]);

/**
 * Chama a atenção de quem não está olhando: som, vibração e, onde dá, notificação do sistema. O
 * prefixo diz o que mudou no problema, no idioma da tela.
 */
export function announce(
  { kind, level, key, title, text }: AlertEvent,
  prefixes: Record<AlertEvent['kind'], string>,
): void {
  const resolved = kind === 'resolved';
  const critical = level === 'critical' && !resolved;
  beep(resolved ? [660] : critical ? [880, 880, 880] : [660, 880]);
  // O iPhone não vibra a pedido de uma página.
  if ('vibrate' in navigator) {
    navigator.vibrate(resolved ? 150 : critical ? [300, 120, 300, 120, 300] : [200, 100, 200]);
  }
  if (canNotify() && Notification.permission === 'granted') {
    try {
      new Notification(prefixes[kind] + title, { body: text, tag: key });
    } catch {
      // No Android, só um service worker pode notificar, e ele exige HTTPS.
    }
  }
}
