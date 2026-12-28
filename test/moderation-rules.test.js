// As 4 regras que a pessoa lê no motivo são as dos Termos (beta-5, seção 6) e da
// tela «Regras do Nexus» do site, palavra por palavra. Mudar uma pede as três.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { RULES, RULE_BY_REASON, parseRule } = require('../lib/moderation-decisions');
const { REASON_CODES } = require('../lib/post-reports');

test('o texto das 4 regras', () => {
  assert.deepEqual(RULES, {
    1: 'Trate as pessoas com respeito.',
    2: 'É proibido ofender, ameaçar, perseguir, discriminar ou expor alguém.',
    3: 'É proibido conteúdo sexual, violento ou ilegal, spam e golpe.',
    4: 'É proibido incentivar alguém a se machucar, a ficar sem comer ou a correr outro risco à saúde.'
  });
});

test('todo motivo de denúncia tem uma regra da lista', () => {
  for (const code of REASON_CODES) assert.equal(parseRule({ rule: RULE_BY_REASON[code] }), RULE_BY_REASON[code], code);
});
