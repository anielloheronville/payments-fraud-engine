import { type FormEvent, useState } from 'react';
import { ApiError, createApi } from './api';
import type { Session } from './App';
import { useLocale, useTitle } from './language';
import { LanguageSwitch } from './LanguageSwitch';

interface Props {
  expired: boolean;
  onSignIn: (session: Session) => void;
}

/**
 * Aceita o token colado junto com o que está ao lado dele no .env ("nome:token" ou a linha
 * inteira), com aspas, espaços ou caracteres invisíveis: nada disso pode fazer parte de um token.
 */
function cleanToken(text: string): string {
  const [last = ''] = text.trim().split(/[:=]/).slice(-1);
  return last.replace(/[^A-Za-z0-9._~-]/g, '');
}

/** O que deu errado, sem o texto: quem troca o idioma com o erro na tela lê o erro no novo. */
type Problem = 'expired' | 'unreachable' | { rejectedLength: number } | null;

export function Login({ expired, onSignIn }: Props) {
  const { t } = useLocale();
  useTitle(t.header.titles.review);
  const [text, setText] = useState('');
  const [visible, setVisible] = useState(false);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<Problem>(expired ? 'expired' : null);
  const error =
    problem === null
      ? ''
      : typeof problem === 'string'
        ? t.login[problem]
        : t.login.notRecognized(problem.rejectedLength);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const token = cleanToken(text);
    setPending(true);
    setProblem(null);
    try {
      const { name } = await createApi(token).me();
      onSignIn({ name, token });
    } catch (failure) {
      const rejected = failure instanceof ApiError && failure.status === 401;
      setProblem(rejected ? { rejectedLength: token.length } : 'unreachable');
      setPending(false);
    }
  }

  return (
    <main className="grid min-h-dvh place-items-center p-4">
      <form
        onSubmit={submit}
        className="w-full max-w-sm space-y-4 rounded-xl border border-line bg-surface p-6"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold">{t.header.titles.review}</h1>
            <p className="mt-1 text-ink-soft">{t.login.intro}</p>
          </div>
          <LanguageSwitch />
        </div>
        <label className="block">
          <span className="mb-1.5 block font-medium">Token</span>
          <input
            type={visible ? 'text' : 'password'}
            // Sem isto, o navegador pode preencher o campo com uma senha antiga.
            autoComplete="off"
            spellCheck={false}
            autoFocus
            required
            value={text}
            onChange={(event) => setText(event.target.value)}
            className="w-full rounded-lg border border-neutral bg-page px-3 py-2"
          />
        </label>
        <label className="flex items-center gap-2 text-ink-soft">
          <input
            type="checkbox"
            checked={visible}
            onChange={(event) => setVisible(event.target.checked)}
          />
          {t.login.show}
        </label>
        {error && (
          <p role="alert" className="font-medium">
            ⚠ {error}
          </p>
        )}
        <button
          disabled={pending}
          className="w-full rounded-lg bg-ink px-3 py-2 font-medium text-surface disabled:opacity-60"
        >
          {pending ? t.login.signingIn : t.login.signIn}
        </button>
      </form>
    </main>
  );
}
