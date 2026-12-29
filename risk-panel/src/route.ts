import { useSyncExternalStore } from 'react';

export type Route = 'review' | 'live';

/** A tela vem do endereço, e assim o link do "Ao vivo" pode ficar salvo no celular. */
export const ROUTES: Record<Route, string> = { review: '#/', live: '#/ao-vivo' };

function subscribe(onChange: () => void) {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash);
  return hash === ROUTES.live ? 'live' : 'review';
}
