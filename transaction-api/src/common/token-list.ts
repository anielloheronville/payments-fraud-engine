import { createHash, timingSafeEqual } from 'node:crypto';
import type { Credential } from '@payments/shared';

/** Reconhece de quem é um token do cabeçalho Authorization. Guarda só o resumo de cada um. */
export class TokenList {
  private readonly known: { name: string; digest: Buffer }[];

  constructor(credentials: Credential[]) {
    this.known = credentials.map(({ name, token }) => ({ name, digest: digest(token) }));
  }

  owner(header: string | undefined): string | undefined {
    const received = digest(/^Bearer (\S+)$/i.exec(header ?? '')?.[1] ?? '');
    // Comparar resumos em tempo constante não revela, pela demora, quanto do token está certo.
    return this.known.find((known) => timingSafeEqual(known.digest, received))?.name;
  }
}

function digest(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}
