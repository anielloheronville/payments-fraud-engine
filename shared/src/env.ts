export interface Credential {
  name: string;
  token: string;
}

const CREDENTIAL = /^([a-z0-9._-]{2,40}):([A-Za-z0-9._~-]{24,})$/;

/** Lê variáveis de ambiente e reúne todos os erros, para informá-los de uma só vez. */
export class EnvReader {
  private readonly errors: string[] = [];

  constructor(private readonly raw: Record<string, unknown>) {}

  text(name: string, options: { fallback?: string; minLength?: number } = {}): string {
    const value = this.raw[name] ?? options.fallback;
    if (typeof value !== 'string' || value === '') {
      this.errors.push(`${name} é obrigatória`);
      return '';
    }
    if (options.minLength && value.length < options.minLength) {
      this.errors.push(`${name} deve ter pelo menos ${options.minLength} caracteres`);
    }
    return value;
  }

  integer(name: string, options: { fallback: number; min: number; max: number }): number {
    const value = Number(this.raw[name] ?? options.fallback);
    if (!Number.isInteger(value) || value < options.min || value > options.max) {
      this.errors.push(`${name} deve ser um inteiro entre ${options.min} e ${options.max}`);
    }
    return value;
  }

  flag(name: string, fallback: boolean): boolean {
    const value = this.raw[name] ?? String(fallback);
    if (value !== 'true' && value !== 'false') this.errors.push(`${name} deve ser true ou false`);
    return value === 'true';
  }

  /** Lê uma lista nome:token,nome:token. Sem a variável, a lista é vazia. */
  credentials(name: string): Credential[] {
    const value = this.raw[name];
    if (typeof value !== 'string' || value === '') return [];
    const entries = value.split(',');
    const credentials = entries.map((entry) => {
      const [, user, token] = CREDENTIAL.exec(entry.trim()) ?? [];
      return { name: user ?? '', token: token ?? '' };
    });
    // O valor não aparece no erro, porque a mensagem vai para o log.
    if (credentials.some((credential) => !credential.token)) {
      this.errors.push(
        `${name} deve ser nome:token,nome:token, com tokens de 24 caracteres ou mais`,
      );
    }
    return credentials;
  }

  /** Lê uma lista de endereços HTTP separados por vírgula. */
  urls(name: string, count: number): string[] {
    const value = this.raw[name];
    const urls = typeof value === 'string' && value !== '' ? value.split(',') : [];
    if (urls.length !== count || !urls.every((url) => URL.canParse(url))) {
      this.errors.push(`${name} deve ter ${count} endereço(s) HTTP separados por vírgula`);
    }
    return urls.map((url) => url.replace(/\/$/, ''));
  }

  /** Impede a subida do serviço se alguma variável for inválida. */
  assertValid(): void {
    if (this.errors.length > 0) {
      throw new Error(`Configuração inválida: ${this.errors.join('; ')}`);
    }
  }
}
