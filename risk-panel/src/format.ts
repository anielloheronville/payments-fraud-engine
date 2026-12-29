import { count, duration, type Language, LOCALES, percent } from '@payments/shared/alerts';

export type Formats = ReturnType<typeof formats>;

/**
 * Números, valores e horários do jeito do idioma da tela. Quantidades, percentuais e durações saem
 * iguais aos dos avisos que o vigia manda para o celular.
 */
export function formats(language: Language) {
  const locale = LOCALES[language];
  const instant = (value: string | number, options: Intl.DateTimeFormatOptions) =>
    new Date(value).toLocaleString(locale, options);

  function money(cents: number, currency: string): string {
    return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(cents / 100);
  }

  return {
    count: (value: number) => count(value, language),
    percent: (share: number) => percent(share, language),
    duration: (seconds: number) => duration(seconds, language),

    /** Número inteiro com separador de milhar. */
    number: (value: number) => value.toLocaleString(locale),

    /** Quantas vezes um valor é o outro, ou quanto passa dele: "2,5", "35%". */
    times: (ratio: number) => ratio.toLocaleString(locale, { maximumFractionDigits: 1 }),
    excess: (ratio: number) =>
      (ratio - 1).toLocaleString(locale, { style: 'percent', maximumSignificantDigits: 2 }),

    money,

    /** Valores de um milhão para cima em poucas letras, para caber em um cartão: "R$ 164,3 mi". */
    shortMoney: (cents: number, currency: string): string => {
      if (Math.abs(cents) < 100_000_000) return money(cents, currency);
      return new Intl.NumberFormat(locale, {
        style: 'currency',
        currency,
        notation: 'compact',
        maximumFractionDigits: 1,
      }).format(cents / 100);
    },

    // Em inglês, o mês vai por extenso: "12/01" seria janeiro para uns e dezembro para outros.
    dateTime: (iso: string) =>
      instant(iso, {
        dateStyle: language === 'pt' ? 'short' : 'medium',
        timeStyle: 'medium',
        hourCycle: 'h23',
      }),
    date: (iso: string) => instant(iso, { dateStyle: language === 'pt' ? 'short' : 'medium' }),

    /** Para eixos e números grandes: "950", "12,5 mil", "1,2 mi". */
    compact: (value: number): string => {
      if (value < 10_000) return count(value, language);
      return value.toLocaleString(locale, { notation: 'compact', maximumFractionDigits: 1 });
    },

    /** Tempo curto, de um prazo ou de uma liquidação: "250 ms", "1,5 s", "2 min". */
    shortTime: (ms: number): string => {
      if (ms < 1_000) return `${ms} ms`;
      if (ms < 60_000) return `${(ms / 1_000).toLocaleString(locale)} s`;
      return duration(ms / 1_000, language);
    },

    /** Hora com segundos, sempre de 0 a 23: é o relógio de quem opera, sem "AM" e "PM". */
    clock: (ms: number) =>
      instant(ms, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }),
    /** Hora e minuto, para o eixo do gráfico. */
    minute: (ms: number) => instant(ms, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),

    elapsed: (iso: string) => duration((Date.now() - Date.parse(iso)) / 1000, language),
  };
}
