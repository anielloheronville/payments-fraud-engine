/** Os idiomas da tela e dos avisos. Onde ninguém escolhe, vale o português. */
export const LANGUAGES = ['pt', 'en'] as const;
export type Language = (typeof LANGUAGES)[number];

/** A região que dá o formato dos números, dos valores e das datas em cada idioma. */
export const LOCALES: Record<Language, string> = { pt: 'pt-BR', en: 'en-US' };

export function isLanguage(value: unknown): value is Language {
  return LANGUAGES.some((language) => language === value);
}
