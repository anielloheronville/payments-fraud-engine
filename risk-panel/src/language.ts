import { type Language, LOCALES } from '@payments/shared/alerts';
import { useEffect, useSyncExternalStore } from 'react';
import { chooseLanguage, LOCALE, type Locale } from './texts';

// Ao contrário do token, a escolha do idioma pode ficar guardada no aparelho.
const STORAGE_KEY = 'risk-panel.language';
const ADDRESS_KEY = 'lang';

const listeners = new Set<() => void>();
let current = chooseLanguage(
  new URLSearchParams(window.location.search).get(ADDRESS_KEY),
  localStorage.getItem(STORAGE_KEY),
  navigator.language,
);
// Leitores de tela e o corretor do navegador se guiam por isto.
document.documentElement.lang = LOCALES[current];

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  return () => void listeners.delete(onChange);
}

export function setLanguage(language: Language): void {
  current = language;
  localStorage.setItem(STORAGE_KEY, language);
  document.documentElement.lang = LOCALES[language];
  // O idioma do endereço valeria de novo ao recarregar a página, por cima desta escolha.
  const address = new URL(window.location.href);
  if (address.searchParams.has(ADDRESS_KEY)) {
    address.searchParams.delete(ADDRESS_KEY);
    window.history.replaceState(null, '', address);
  }
  listeners.forEach((notify) => notify());
}

/** O idioma da tela, com os textos e os formatos dele. */
export function useLocale(): Locale {
  return LOCALE[useSyncExternalStore(subscribe, () => current)];
}

/** O título da aba, que acompanha a tela e o idioma. */
export function useTitle(title: string): void {
  useEffect(() => {
    document.title = title;
  }, [title]);
}
