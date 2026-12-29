/** Números e tempos por extenso, do jeito que aparecem na tela e nos avisos. */

export function count(value: number): string {
  return value.toLocaleString('pt-BR', { maximumFractionDigits: value < 10 ? 1 : 0 });
}

/** Arredonda para baixo: 99,96% no prazo não pode aparecer como 100%. */
export function percent(share: number): string {
  return (Math.floor(share * 1_000) / 1_000).toLocaleString('pt-BR', {
    style: 'percent',
    maximumFractionDigits: 1,
  });
}

/** Duração em uma ou duas unidades: "45 s", "12 min", "3 h 20 min", "4 dias". */
export function duration(length: number): string {
  const seconds = Math.max(0, Math.floor(length));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  const days = Math.floor(hours / 24);
  return days === 1 ? '1 dia' : `${days} dias`;
}
