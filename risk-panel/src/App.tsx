import { useState } from 'react';
import { Dashboard } from './Dashboard';
import { Login } from './Login';

export interface Session {
  name: string;
  token: string;
}

// O sessionStorage some ao fechar a aba; assim o token não fica guardado no computador.
const STORAGE_KEY = 'risk-panel.session';

export function App() {
  const [session, setSession] = useState<Session | null>(() => {
    const saved = sessionStorage.getItem(STORAGE_KEY);
    return saved ? (JSON.parse(saved) as Session) : null;
  });
  const [expired, setExpired] = useState(false);

  function signIn(next: Session) {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    setExpired(false);
    setSession(next);
  }

  function signOut(wasRejected: boolean) {
    sessionStorage.removeItem(STORAGE_KEY);
    setExpired(wasRejected);
    setSession(null);
  }

  return session ? (
    <Dashboard session={session} onSignOut={signOut} />
  ) : (
    <Login expired={expired} onSignIn={signIn} />
  );
}
