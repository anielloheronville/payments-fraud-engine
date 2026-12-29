import { LANGUAGES } from '@payments/shared/alerts';
import { setLanguage, useLocale } from './language';

/** Troca o idioma da tela na hora. Fica no cabeçalho e na tela de entrada. */
export function LanguageSwitch() {
  const { language, t } = useLocale();
  return (
    <div
      role="group"
      aria-label={t.language.label}
      className="flex gap-1 rounded-lg border border-line bg-surface p-1"
    >
      {LANGUAGES.map((option) => (
        <button
          key={option}
          type="button"
          aria-label={t.language.names[option]}
          title={t.language.names[option]}
          aria-pressed={option === language}
          onClick={() => setLanguage(option)}
          className="rounded-md px-2 py-0.5 text-ink-soft uppercase aria-pressed:bg-accent-wash aria-pressed:font-semibold aria-pressed:text-ink"
        >
          {option}
        </button>
      ))}
    </div>
  );
}
