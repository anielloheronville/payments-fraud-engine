import { ALERT_PHRASES, isLanguage, type Language } from '@payments/shared/alerts';
import type { RiskRule, TransactionType } from './api';
import { type Formats, formats } from './format';

type Period = 'recent' | 'window';

/**
 * Tudo o que o painel escreve, em cada idioma. Os textos dos alertas vêm das regras compartilhadas
 * com o vigia; os daqui são os da tela.
 */
export interface Texts {
  loading: string;
  noConnection: string;
  /** Quando quem responde é o proxy, e não a API. */
  noAnswer: string;
  /**
   * Erros que a API explica em português. Em outro idioma, o painel diz o que o código de resposta
   * quer dizer nas rotas que ele usa.
   */
  refused(status: number, fromApi: string): string;
  language: { label: string; names: Record<Language, string> };

  header: {
    screens: string;
    titles: { live: string; review: string };
    signOut: string;
    updated(time: string): string;
    /** Completa o motivo da falha com a hora dos dados que estão na tela. */
    dataFrom(time: string): string;
  };

  login: {
    intro: string;
    show: string;
    signIn: string;
    signingIn: string;
    expired: string;
    notRecognized(length: number): string;
    unreachable: string;
  };

  live: {
    apiDown: { title: string; text: string };
    failed: string;
    /** O aviso que acompanha quem rolou a tela para baixo. */
    sticky(title: string, alerts: number): string;
    status: string;
    halted(waiting: number): string;
    onTime(period: Period, targetMs: number): string;
    nothingSettled(windowSeconds: number): string;
    goal(share: number): string;
    /** No lugar de `goal`, quando o percentual não está na tela. */
    goalWithin(share: number, targetMs: number): string;
    /** Em quanto tempo ficaram prontas a metade e 95% das operações. Infinito: acima da medida. */
    spread(halfMs: number, mostMs: number, lastBoundMs: number): string;
    prefixes: { opened: string; worsened: string; resolved: string };
    alerts: string;
    /** O botão que liga os avisos da tela; `vibrates` onde o aparelho vibra. */
    signal(on: boolean, vibrates: boolean): string;
    noAlerts: string;
    signalNote: string;
    last(windowSeconds: number): string;
    charts: string;
    settledPerSecond: string;
    perSecond: string;
    onTimeShort: string;
    settledOnTime(targetMs: number): string;
    shareOnTime: string;
    goalLine(share: number): string;
    now: string;
    asTable: string;
    table: { from: string; received: string; settled: string; onTime: string };
    received: string;
    inTheLast(windowSeconds: number): string;
    settled: string;
    amountSettled: string;
    sentToReview: string;
    ofReceived(share: number): string;
    reviewingNow: string;
    oldestReview(amount: string | null, seconds: number): string;
    openQueue: string;
    eventQueue: string;
    waitingByStage: string;
    upTo(events: number): string;
    oldest(seconds: number): string;
    longestWait: string;
    inTransit: string;
    deadLetters: string;
    needsReview: string;
    kafkaNote: string;
    kafkaSilent: string;
    /** A espera estimada em uma etapa do Kafka. Infinito: nada foi liquidado para estimar. */
    waitNote(delaySeconds: number): string;
  };

  review: {
    decided(approved: boolean, amount: string | null): string;
    choose: string;
    nothing: string;
    queue: string;
    all: string;
    order: string;
    byRisk: string;
    byWait: string;
    incomplete: string;
    queueFailed: string;
    queueLoading: string;
    noneToShow: string;
    emptyQueue: string;
    ago(elapsed: string): string;
    showing(shown: number, total: number): string;
    summary: {
      inQueue: string;
      amount: string;
      multipleRules: string;
      longestWait: string;
      none: string;
    };
    inReview: string;
    back: string;
    made(type: string, when: string): string;
    risk: string;
    riskScore: string;
    critical: string;
    high: string;
    from: string;
    customer: string;
    to: string;
    merchant: string;
    since(date: string): string;
    card: string;
    cardEnding(last4: string): string;
    notProvided: string;
    accountFlag(status: string): string;
    why: string;
    history: string;
    columns: { date: string; to: string; status: string; amount: string };
    thisOne: string;
    transactions(value: number): string;
    limit(limit: string, ratio: number, description: string): string;
    outcome(status: string, decision: { analyst: string; decidedAt: string } | null): string;
    reason(text: string): string;
    reasonLabel: string;
    reasonNote: string;
    commonReasons: Record<TransactionType, string[]>;
    reject: string;
    approve: string;
    rules: Record<RiskRule, { label: string; description: string }>;
    types: Record<TransactionType, string>;
    statuses: Record<string, string>;
  };
}

function portuguese(f: Formats): Texts {
  const periods = ALERT_PHRASES.pt.periods;
  const within = (ms: number, lastBoundMs: number) =>
    Number.isFinite(ms) ? `em até ${f.shortTime(ms)}` : `em mais de ${f.shortTime(lastBoundMs)}`;
  const accounts: Record<string, string> = { FROZEN: 'congelada', CLOSED: 'encerrada' };
  const statuses: Record<string, string> = {
    PENDING: 'Em avaliação',
    FLAGGED: 'Em revisão',
    APPROVED: 'Aprovada',
    REJECTED: 'Rejeitada',
    IN_TRANSIT: 'Em trânsito',
    RETURNED: 'Devolvida',
    SETTLED: 'Liquidada',
    REFUNDED: 'Estornada',
  };
  return {
    loading: 'Carregando…',
    noConnection: 'Sem conexão com a API',
    noAnswer: 'A API não respondeu. Tente de novo em instantes.',
    refused: (_status, fromApi) => fromApi,
    language: { label: 'Idioma', names: { pt: 'Português', en: 'Inglês' } },

    header: {
      screens: 'Telas',
      titles: { live: 'Ao vivo', review: 'Revisão de risco' },
      signOut: 'Sair',
      updated: (time) => `Atualizado às ${time}`,
      dataFrom: (time) => `; dados das ${time}`,
    },

    login: {
      intro: 'Entre com o seu token de analista.',
      show: 'Mostrar o token',
      signIn: 'Entrar',
      signingIn: 'Entrando…',
      expired: 'Seu token não é mais aceito. Entre de novo.',
      notRecognized: (length) =>
        `Token não reconhecido. Chegaram ${length} caracteres: confira se é o token inteiro.`,
      unreachable: 'Não foi possível falar com a API.',
    },

    live: {
      apiDown: {
        title: ALERT_PHRASES.pt.titles.api,
        text: 'O painel não consegue falar com a API. Os números da tela pararam de atualizar.',
      },
      failed: 'Não foi possível carregar os números.',
      sticky: (title, alerts) => `${title}: ${alerts} ${alerts === 1 ? 'alerta' : 'alertas'}. Ver`,
      status: 'Situação',
      halted: (waiting) =>
        `sem liquidar nenhuma operação, com ${f.count(waiting)} ${waiting === 1 ? 'evento esperando' : 'eventos esperando'}.`,
      onTime: (period, targetMs) =>
        `das operações ${periods[period]} foram liquidadas em até ${f.shortTime(targetMs)}.`,
      nothingSettled: (windowSeconds) =>
        `Nenhuma operação liquidada nos últimos ${f.duration(windowSeconds)}.`,
      goal: (share) => `Meta: ${f.percent(share)}.`,
      goalWithin: (share, targetMs) => `Meta: ${f.percent(share)} em até ${f.shortTime(targetMs)}.`,
      spread: (halfMs, mostMs, lastBoundMs) =>
        `Metade ${within(halfMs, lastBoundMs)}; 95% ${within(mostMs, lastBoundMs)}.`,
      prefixes: { opened: '', worsened: 'Piorou: ', resolved: 'Resolvido: ' },
      alerts: 'Alertas',
      signal: (on, vibrates) =>
        `${on ? 'Avisando' : 'Avisar'} com ${vibrates ? 'som e vibração' : 'som'}`,
      noAlerts: 'Nenhum alerta desde que esta tela foi aberta.',
      signalNote:
        'Os avisos desta tela tocam com ela aberta. Com o celular bloqueado, quem avisa é o vigia de alertas, se estiver ligado.',
      last: (windowSeconds) => `Últimos ${f.duration(windowSeconds)}`,
      charts: 'Gráficos. Use as setas para ler cada intervalo.',
      settledPerSecond: 'Operações liquidadas por segundo',
      perSecond: 'por segundo',
      onTimeShort: 'no prazo',
      settledOnTime: (targetMs) => `Liquidadas no prazo, de até ${f.shortTime(targetMs)}`,
      shareOnTime: 'Parte das operações liquidadas no prazo',
      goalLine: (share) => `meta ${f.percent(share)}`,
      now: 'agora',
      asTable: 'Ver em tabela, minuto a minuto',
      table: {
        from: 'A partir de',
        received: 'Recebidas',
        settled: 'Liquidadas',
        onTime: 'No prazo',
      },
      received: 'Recebidas',
      inTheLast: (windowSeconds) => `nos últimos ${f.duration(windowSeconds)}`,
      settled: 'Liquidadas',
      amountSettled: 'Valor liquidado',
      sentToReview: 'Enviadas à revisão',
      ofReceived: (share) => `${f.percent(share)} das recebidas`,
      reviewingNow: 'Em análise agora',
      oldestReview: (amount, seconds) =>
        `${amount ? `${amount}, ` : ''}a mais antiga há ${f.duration(seconds)}.`,
      openQueue: 'Abrir a fila',
      eventQueue: 'Fila de eventos',
      waitingByStage: 'Eventos esperando em cada etapa',
      upTo: (events) => `até ${f.count(events)}`,
      oldest: (seconds) => `o mais antigo há ${f.duration(seconds)}`,
      longestWait: 'maior espera',
      inTransit: 'Dinheiro em trânsito',
      deadLetters: 'Fila de erros (DLQ)',
      needsReview: 'precisa de análise',
      kafkaNote:
        'No Kafka, o número é um teto: inclui o que o serviço já processou e ainda não confirmou, o que ele faz uma vez por segundo.',
      kafkaSilent: 'Sem resposta do Kafka, não há como medir as filas dele.',
      waitNote(delaySeconds) {
        if (!Number.isFinite(delaySeconds)) return 'nada foi liquidado no último meio minuto';
        return delaySeconds >= 1 ? `cerca de ${f.duration(delaySeconds)} de fila` : 'em dia';
      },
    },

    review: {
      decided: (approved, amount) =>
        `Pagamento${amount ? ` de ${amount}` : ''} ${approved ? 'aprovado' : 'rejeitado'}.`,
      choose: 'Escolha uma transação da fila para analisar.',
      nothing: 'Nada para analisar agora.',
      queue: 'Fila de transações suspeitas',
      all: 'Todas',
      order: 'Ordem',
      byRisk: 'Maior risco',
      byWait: 'Maior espera',
      incomplete:
        'Fila incompleta: uma parte do banco está fora do ar. As transações dela aparecem quando ela voltar.',
      queueFailed: 'Não foi possível carregar a fila.',
      queueLoading: 'Carregando a fila…',
      noneToShow: 'Nenhuma transação para mostrar.',
      emptyQueue: 'Fila vazia: nenhuma transação suspeita.',
      ago: (elapsed) => `há ${elapsed}`,
      showing: (shown, total) =>
        `Mostrando ${shown} de ${f.number(total)}. As próximas aparecem conforme a fila anda.`,
      summary: {
        inQueue: 'Na fila',
        amount: 'Valor em análise',
        multipleRules: 'Violam mais de uma regra',
        longestWait: 'Maior espera',
        none: 'Nenhuma',
      },
      inReview: 'Transação em análise',
      back: '← Voltar à fila',
      made: (type, when) => `${type} em ${when}`,
      risk: 'Risco',
      riskScore: 'Pontuação de risco',
      critical: 'Crítico',
      high: 'Alto',
      from: 'Origem',
      customer: 'Cliente',
      to: 'Destino',
      merchant: 'Lojista',
      since: (date) => `Desde ${date}`,
      card: 'Cartão',
      cardEnding: (last4) => `final ${last4}`,
      notProvided: 'Não informado',
      accountFlag: (status) => `Conta ${accounts[status] ?? status.toLowerCase()}`,
      why: 'Por que foi marcada',
      history: 'Compras e Pix da conta até esta transação',
      columns: { date: 'Data', to: 'Para', status: 'Situação', amount: 'Valor' },
      thisOne: 'Esta',
      transactions: (value) => `${f.number(value)} transações`,
      limit: (limit, ratio, description) =>
        `Limite de ${limit}; ${ratio < 2 ? `${f.excess(ratio)} acima` : `${f.times(ratio)}× o permitido`}. ${description}`,
      outcome: (status, decision) =>
        `${statuses[status] ?? status}${decision ? ` por ${decision.analyst} em ${f.dateTime(decision.decidedAt)}` : ''}`,
      reason: (text) => `Motivo: ${text}`,
      reasonLabel: 'Motivo da decisão',
      reasonNote: ' (obrigatório, fica na auditoria)',
      commonReasons: {
        PURCHASE: [
          'Cliente confirmou a compra',
          'Compatível com o histórico da conta',
          'Cliente não reconhece a compra',
          'Padrão de teste de cartão',
        ],
        PIX: [
          'Cliente confirmou o Pix',
          'Compatível com o histórico da conta',
          'Cliente não reconhece o Pix',
          'Suspeita de golpe',
        ],
      },
      reject: 'Rejeitar pagamento',
      approve: 'Aprovar pagamento',
      rules: {
        HIGH_AMOUNT: {
          label: 'Valor alto',
          description: 'O valor passa do limite por transação.',
        },
        VELOCITY_COUNT: {
          label: 'Muitas transações',
          description:
            'A conta fez transações demais em poucos minutos, padrão de quem testa cartões.',
        },
        VELOCITY_AMOUNT: {
          label: 'Total alto',
          description: 'A soma em poucos minutos passa do limite, mesmo com valores menores.',
        },
      },
      types: { PURCHASE: 'Compra com cartão', PIX: 'Pix' },
      statuses,
    },
  };
}

function english(f: Formats): Texts {
  const periods = ALERT_PHRASES.en.periods;
  const within = (ms: number, lastBoundMs: number) =>
    Number.isFinite(ms) ? `within ${f.shortTime(ms)}` : `in over ${f.shortTime(lastBoundMs)}`;
  const accounts: Record<string, string> = { FROZEN: 'frozen', CLOSED: 'closed' };
  const statuses: Record<string, string> = {
    PENDING: 'Being assessed',
    FLAGGED: 'Under review',
    APPROVED: 'Approved',
    REJECTED: 'Rejected',
    IN_TRANSIT: 'In transit',
    RETURNED: 'Returned',
    SETTLED: 'Settled',
    REFUNDED: 'Refunded',
  };
  return {
    loading: 'Loading…',
    noConnection: 'No connection to the API',
    noAnswer: 'The API did not respond. Try again in a moment.',
    refused(status) {
      // O único pedido com texto livre é o motivo da decisão.
      if (status === 400) return 'Reason not accepted: use 5 to 500 characters and no card number.';
      if (status === 404) return 'Transaction not found.';
      if (status === 409) return 'This transaction is no longer waiting for review.';
      if (status === 503) return 'The bank is unavailable right now. Try again in a moment.';
      return `The API refused the request (HTTP ${status}).`;
    },
    language: { label: 'Language', names: { pt: 'Portuguese', en: 'English' } },

    header: {
      screens: 'Screens',
      titles: { live: 'Live', review: 'Risk review' },
      signOut: 'Sign out',
      updated: (time) => `Updated at ${time}`,
      dataFrom: (time) => `; data from ${time}`,
    },

    login: {
      intro: 'Sign in with your analyst token.',
      show: 'Show the token',
      signIn: 'Sign in',
      signingIn: 'Signing in…',
      expired: 'Your token is no longer accepted. Sign in again.',
      notRecognized: (length) =>
        `Token not recognized. ${length} characters arrived: check that it is the whole token.`,
      unreachable: 'Could not reach the API.',
    },

    live: {
      apiDown: {
        title: ALERT_PHRASES.en.titles.api,
        text: 'The panel cannot reach the API. The numbers on the screen have stopped updating.',
      },
      failed: 'Could not load the numbers.',
      sticky: (title, alerts) => `${title}: ${alerts} ${alerts === 1 ? 'alert' : 'alerts'}. View`,
      status: 'Status',
      halted: (waiting) =>
        `without settling any transaction, with ${f.count(waiting)} ${waiting === 1 ? 'event waiting' : 'events waiting'}.`,
      onTime: (period, targetMs) =>
        `of the transactions ${periods[period]} settled within ${f.shortTime(targetMs)}.`,
      nothingSettled: (windowSeconds) =>
        `No transaction settled in the last ${f.duration(windowSeconds)}.`,
      goal: (share) => `Goal: ${f.percent(share)}.`,
      goalWithin: (share, targetMs) => `Goal: ${f.percent(share)} within ${f.shortTime(targetMs)}.`,
      spread: (halfMs, mostMs, lastBoundMs) =>
        `Half ${within(halfMs, lastBoundMs)}; 95% ${within(mostMs, lastBoundMs)}.`,
      prefixes: { opened: '', worsened: 'Worse: ', resolved: 'Resolved: ' },
      alerts: 'Alerts',
      signal: (on, vibrates) =>
        `${on ? 'Alerting' : 'Alert'} with ${vibrates ? 'sound and vibration' : 'sound'}`,
      noAlerts: 'No alerts since this screen was opened.',
      signalNote:
        'This screen only alerts while it is open. With the phone locked, the alert notifier takes over, if it is running.',
      last: (windowSeconds) => `Last ${f.duration(windowSeconds)}`,
      charts: 'Charts. Use the arrow keys to read each interval.',
      settledPerSecond: 'Transactions settled per second',
      perSecond: 'per second',
      onTimeShort: 'on time',
      settledOnTime: (targetMs) => `Settled on time, within ${f.shortTime(targetMs)}`,
      shareOnTime: 'Share of transactions settled on time',
      goalLine: (share) => `goal ${f.percent(share)}`,
      now: 'now',
      asTable: 'View as a table, minute by minute',
      table: { from: 'From', received: 'Received', settled: 'Settled', onTime: 'On time' },
      received: 'Received',
      inTheLast: (windowSeconds) => `in the last ${f.duration(windowSeconds)}`,
      settled: 'Settled',
      amountSettled: 'Amount settled',
      sentToReview: 'Sent to review',
      ofReceived: (share) => `${f.percent(share)} of those received`,
      reviewingNow: 'Under review now',
      oldestReview: (amount, seconds) =>
        `${amount ? `${amount}, ` : ''}the oldest for ${f.duration(seconds)}.`,
      openQueue: 'Open the queue',
      eventQueue: 'Event queue',
      waitingByStage: 'Events waiting at each step',
      upTo: (events) => `up to ${f.count(events)}`,
      oldest: (seconds) => `the oldest for ${f.duration(seconds)}`,
      longestWait: 'longest wait',
      inTransit: 'Money in transit',
      deadLetters: 'Dead-letter queue (DLQ)',
      needsReview: 'needs a look',
      kafkaNote:
        'For Kafka, the number is a ceiling: it includes what the service has processed and not yet committed, which it does once a second.',
      kafkaSilent: 'With Kafka not responding, its queues cannot be measured.',
      waitNote(delaySeconds) {
        if (!Number.isFinite(delaySeconds)) return 'nothing settled in the last half minute';
        return delaySeconds >= 1 ? `about ${f.duration(delaySeconds)} of queue` : 'up to date';
      },
    },

    review: {
      decided: (approved, amount) =>
        `Payment${amount ? ` of ${amount}` : ''} ${approved ? 'approved' : 'rejected'}.`,
      choose: 'Pick a transaction from the queue to review.',
      nothing: 'Nothing to review right now.',
      queue: 'Queue of suspicious transactions',
      all: 'All',
      order: 'Order',
      byRisk: 'Highest risk',
      byWait: 'Longest wait',
      incomplete:
        'Incomplete queue: one shard of the bank is down. Its transactions will show up when it is back.',
      queueFailed: 'Could not load the queue.',
      queueLoading: 'Loading the queue…',
      noneToShow: 'No transactions to show.',
      emptyQueue: 'Empty queue: no suspicious transactions.',
      ago: (elapsed) => `${elapsed} ago`,
      showing: (shown, total) =>
        `Showing ${shown} of ${f.number(total)}. The next ones appear as the queue moves.`,
      summary: {
        inQueue: 'In the queue',
        amount: 'Amount under review',
        multipleRules: 'Break more than one rule',
        longestWait: 'Longest wait',
        none: 'None',
      },
      inReview: 'Transaction under review',
      back: '← Back to the queue',
      made: (type, when) => `${type} on ${when}`,
      risk: 'Risk',
      riskScore: 'Risk score',
      critical: 'Critical',
      high: 'High',
      from: 'From',
      customer: 'Customer',
      to: 'To',
      merchant: 'Merchant',
      since: (date) => `Since ${date}`,
      card: 'Card',
      cardEnding: (last4) => `ending in ${last4}`,
      notProvided: 'Not provided',
      accountFlag: (status) => `Account ${accounts[status] ?? status.toLowerCase()}`,
      why: 'Why it was flagged',
      history: 'Card purchases and Pix from this account up to this transaction',
      columns: { date: 'Date', to: 'To', status: 'Status', amount: 'Amount' },
      thisOne: 'This one',
      transactions: (value) => `${f.number(value)} transactions`,
      limit: (limit, ratio, description) =>
        `Limit of ${limit}; ${ratio < 2 ? `${f.excess(ratio)} over` : `${f.times(ratio)}× the limit`}. ${description}`,
      outcome: (status, decision) =>
        `${statuses[status] ?? status}${decision ? ` by ${decision.analyst} on ${f.dateTime(decision.decidedAt)}` : ''}`,
      reason: (text) => `Reason: ${text}`,
      reasonLabel: 'Reason for the decision',
      reasonNote: ' (required, kept in the audit trail)',
      commonReasons: {
        PURCHASE: [
          'Customer confirmed the purchase',
          'Consistent with the account history',
          'Customer does not recognize the purchase',
          'Card testing pattern',
        ],
        PIX: [
          'Customer confirmed the Pix',
          'Consistent with the account history',
          'Customer does not recognize the Pix',
          'Suspected scam',
        ],
      },
      reject: 'Reject payment',
      approve: 'Approve payment',
      rules: {
        HIGH_AMOUNT: {
          label: 'High amount',
          description: 'The amount is over the limit for a single transaction.',
        },
        VELOCITY_COUNT: {
          label: 'Too many transactions',
          description:
            'The account made too many transactions in a few minutes, the pattern of someone testing cards.',
        },
        VELOCITY_AMOUNT: {
          label: 'High total',
          description: 'The total in a few minutes is over the limit, even with smaller amounts.',
        },
      },
      types: { PURCHASE: 'Card purchase', PIX: 'Pix' },
      statuses,
    },
  };
}

export interface Locale {
  language: Language;
  t: Texts;
  f: Formats;
}

const build = (language: Language, texts: (f: Formats) => Texts): Locale => {
  const f = formats(language);
  return { language, t: texts(f), f };
};

export const LOCALE: Record<Language, Locale> = {
  pt: build('pt', portuguese),
  en: build('en', english),
};

/**
 * O idioma em que o painel abre: o do endereço (`?lang=en`), depois o que a pessoa escolheu da
 * última vez e, sem nenhum dos dois, o do navegador. Quem não lê português recebe o inglês.
 */
export function chooseLanguage(
  fromAddress: string | null,
  saved: string | null,
  browser: string,
): Language {
  if (isLanguage(fromAddress)) return fromAddress;
  if (isLanguage(saved)) return saved;
  return browser.toLowerCase().startsWith('pt') ? 'pt' : 'en';
}
