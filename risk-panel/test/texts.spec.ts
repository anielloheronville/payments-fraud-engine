import { expect, it } from 'vitest';
import { formats } from '../src/format';
import { chooseLanguage, LOCALE } from '../src/texts';

const { pt, en } = LOCALE;

it('abre no idioma do endereço, depois no escolhido antes e, por fim, no do navegador', () => {
  expect(chooseLanguage('en', 'pt', 'pt-BR')).toBe('en');
  expect(chooseLanguage(null, 'en', 'pt-BR')).toBe('en');
  expect(chooseLanguage(null, null, 'pt-BR')).toBe('pt');
  expect(chooseLanguage(null, null, 'PT')).toBe('pt');
  // Quem não lê português recebe o inglês.
  expect(chooseLanguage(null, null, 'en-GB')).toBe('en');
  expect(chooseLanguage(null, null, 'de-DE')).toBe('en');
  // Um idioma que o painel não tem não vale como escolha.
  expect(chooseLanguage('fr', 'es', 'pt-BR')).toBe('pt');
});

it('escreve valores, números e horas do jeito de cada idioma', () => {
  const [brazil, abroad] = [formats('pt'), formats('en')];
  // O espaço entre o símbolo e o valor não é o comum: comparar sem ele evita um teste frágil.
  const plain = (text: string) => text.replace(/\s/g, ' ');
  expect(plain(brazil.money(928_250, 'BRL'))).toBe('R$ 9.282,50');
  expect(abroad.money(928_250, 'BRL')).toBe('R$9,282.50');
  expect(plain(brazil.shortMoney(16_430_000_000, 'BRL'))).toBe('R$ 164,3 mi');
  expect(abroad.shortMoney(16_430_000_000, 'BRL')).toBe('R$164.3M');
  expect([plain(brazil.compact(12_500)), abroad.compact(12_500)]).toEqual(['12,5 mil', '12.5K']);
  expect([brazil.shortTime(1_500), abroad.shortTime(1_500)]).toEqual(['1,5 s', '1.5 s']);
  expect([brazil.excess(1.2), abroad.excess(1.2)]).toEqual(['20%', '20%']);

  // Meio-dia e meia-noite e cinco, na hora de quem roda o teste: sem "AM" nem "PM".
  const noon = new Date(2026, 11, 29, 12, 45, 3).getTime();
  const night = new Date(2026, 11, 29, 0, 5, 9).getTime();
  for (const { clock, minute } of [brazil, abroad]) {
    expect([clock(noon), minute(noon)]).toEqual(['12:45:03', '12:45']);
    expect([clock(night), minute(night)]).toEqual(['00:05:09', '00:05']);
  }
  const iso = new Date(noon).toISOString();
  expect(brazil.dateTime(iso)).toBe('29/12/2026, 12:45:03');
  // Em inglês, o mês por extenso: "12/01" seria janeiro para uns e dezembro para outros.
  expect(abroad.dateTime(iso)).toBe('Dec 29, 2026, 12:45:03');
  expect([brazil.date(iso), abroad.date(iso)]).toEqual(['29/12/2026', 'Dec 29, 2026']);
});

it('diz a situação do banco nos dois idiomas', () => {
  expect(pt.t.live.onTime('recent', 3_000)).toBe(
    'das operações do último minuto foram liquidadas em até 3 s.',
  );
  expect(en.t.live.onTime('recent', 3_000)).toBe(
    'of the transactions in the last minute settled within 3 s.',
  );
  expect(pt.t.live.spread(500, 750, 60_000)).toBe('Metade em até 500 ms; 95% em até 750 ms.');
  expect(en.t.live.spread(500, 750, 60_000)).toBe('Half within 500 ms; 95% within 750 ms.');
  // Acima da última faixa medida, só dá para dizer que passou dela.
  expect(pt.t.live.spread(500, Infinity, 60_000)).toContain('95% em mais de 1 min.');
  expect(en.t.live.spread(500, Infinity, 60_000)).toContain('95% in over 1 min.');
  expect(pt.t.live.halted(497)).toBe('sem liquidar nenhuma operação, com 497 eventos esperando.');
  expect(en.t.live.halted(497)).toBe('without settling any transaction, with 497 events waiting.');
  expect([pt.t.live.goal(0.95), en.t.live.goalWithin(0.95, 3_000)]).toEqual([
    'Meta: 95%.',
    'Goal: 95% within 3 s.',
  ]);
  expect([pt.t.live.sticky('Com falha', 1), en.t.live.sticky('Failing', 3)]).toEqual([
    'Com falha: 1 alerta. Ver',
    'Failing: 3 alerts. View',
  ]);
  expect([pt.t.live.waitNote(49), en.t.live.waitNote(49), en.t.live.waitNote(0)]).toEqual([
    'cerca de 49 s de fila',
    'about 49 s of queue',
    'up to date',
  ]);
});

it('explica a transação em revisão nos dois idiomas', () => {
  expect(pt.t.review.limit('R$ 10.000,00', 1.2, 'Soma alta.')).toBe(
    'Limite de R$ 10.000,00; 20% acima. Soma alta.',
  );
  expect(en.t.review.limit('R$10,000.00', 2.54, 'High total.')).toBe(
    'Limit of R$10,000.00; 2.5× the limit. High total.',
  );
  expect([pt.t.review.decided(true, 'R$ 90,50'), en.t.review.decided(false, null)]).toEqual([
    'Pagamento de R$ 90,50 aprovado.',
    'Payment rejected.',
  ]);
  expect([pt.t.review.accountFlag('FROZEN'), en.t.review.accountFlag('CLOSED')]).toEqual([
    'Conta congelada',
    'Account closed',
  ]);
  expect(en.t.review.outcome('APPROVED', null)).toBe('Approved');
});

it('em português mostra o que a API explicou; em inglês, o que a recusa quer dizer', () => {
  const fromApi = 'Esta transação não está mais aguardando revisão';
  expect(pt.t.refused(409, fromApi)).toBe(fromApi);
  expect(en.t.refused(409, fromApi)).toBe('This transaction is no longer waiting for review.');
  expect(en.t.refused(418, 'Sou um bule')).toBe('The API refused the request (HTTP 418).');
});
