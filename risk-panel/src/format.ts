import { count, duration } from '@payments/shared/alerts';
import type { RiskRule, TransactionType } from './api';

/** Os mesmos textos dos avisos que o vigia manda para o celular. */
export { count, duration, percent } from '@payments/shared/alerts';

export function money(cents: number, currency: string): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency }).format(cents / 100);
}

/** Valores de um milhão para cima em poucas letras, para caber em um cartão: "R$ 164,3 mi". */
export function shortMoney(cents: number, currency: string): string {
  if (Math.abs(cents) < 100_000_000) return money(cents, currency);
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency,
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(cents / 100);
}

export function dateTime(iso: string): string {
  return new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'medium' });
}

export function date(iso: string): string {
  return new Date(iso).toLocaleDateString('pt-BR');
}

/** Para eixos e números grandes: "950", "12,5 mil", "1,2 mi". */
export function compact(value: number): string {
  if (value < 10_000) return count(value);
  return value.toLocaleString('pt-BR', { notation: 'compact', maximumFractionDigits: 1 });
}

/** Tempo curto, de um prazo ou de uma liquidação: "250 ms", "1,5 s", "2 min". */
export function shortTime(ms: number): string {
  if (ms < 1_000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toLocaleString('pt-BR')} s`;
  return duration(ms / 1_000);
}

export function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString('pt-BR');
}

export function elapsed(iso: string): string {
  return duration((Date.now() - Date.parse(iso)) / 1000);
}

export const RULES: Record<RiskRule, { label: string; description: string; isMoney: boolean }> = {
  HIGH_AMOUNT: {
    label: 'Valor alto',
    description: 'O valor passa do limite por transação.',
    isMoney: true,
  },
  VELOCITY_COUNT: {
    label: 'Muitas transações',
    description: 'A conta fez transações demais em poucos minutos, padrão de quem testa cartões.',
    isMoney: false,
  },
  VELOCITY_AMOUNT: {
    label: 'Total alto',
    description: 'A soma em poucos minutos passa do limite, mesmo com valores menores.',
    isMoney: true,
  },
};

export const TRANSACTION_TYPE: Record<TransactionType, string> = {
  PURCHASE: 'Compra com cartão',
  PIX: 'Pix',
};

export const TRANSACTION_STATUS: Record<string, string> = {
  PENDING: 'Em avaliação',
  FLAGGED: 'Em revisão',
  APPROVED: 'Aprovada',
  REJECTED: 'Rejeitada',
  IN_TRANSIT: 'Em trânsito',
  RETURNED: 'Devolvida',
  SETTLED: 'Liquidada',
  REFUNDED: 'Estornada',
};

export const ACCOUNT_STATUS: Record<string, string> = {
  ACTIVE: 'Ativa',
  FROZEN: 'Congelada',
  CLOSED: 'Encerrada',
};
