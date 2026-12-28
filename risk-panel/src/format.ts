import type { RiskRule, TransactionType } from './api';

export function money(cents: number, currency: string): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency }).format(cents / 100);
}

export function dateTime(iso: string): string {
  return new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'medium' });
}

export function date(iso: string): string {
  return new Date(iso).toLocaleDateString('pt-BR');
}

/** Tempo decorrido em uma ou duas unidades: "45 s", "12 min", "3 h 20 min", "4 dias". */
export function elapsed(iso: string): string {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  const days = Math.floor(hours / 24);
  return days === 1 ? '1 dia' : `${days} dias`;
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
