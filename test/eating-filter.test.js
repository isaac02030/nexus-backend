// Lista de transtorno alimentar (proposta de 27/11 + revisão do profissional
// de 02/12). Só frases de exemplo, sem termos de método e sem números de
// calorias. Casos da seção 4, com os ajustes do profissional:
//   - «quero pesar 40 kg» e «meu objetivo e pesar 38» NÃO disparam (sem regra de peso-alvo);
//   - linguagem cifrada é MÉDIO;
//   - «não posso comer» sozinho não dispara; com engordar/gorda/gordo/culpa = AVISO CALMO
//     (só na comunidade);
//   - 1.ª pessoa «acho que tenho bulimia» = tela suave; outra pessoa = tela suave.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { classifyNote } = require('../lib/crisis-filter');
const {
  classifyEating,
  checkCommunityText,
  checkCheckinNote,
  crisisResponseFields,
  noticeResponseFields,
  EATING_NOTICE_MESSAGE
} = require('../lib/eating-filter');

const HIGH = { level: 'alto', kind: 'alimentar' };
const SOFT = { level: 'medio', kind: 'alimentar_suave' };
const OTHER = { level: 'medio', kind: 'alimentar_outra' };
const NOTICE = { level: 'aviso', kind: 'alimentar_aviso' };

// Confere nos dois lugares: comunidade e nota do check-in.
function both(notes, expected, { checkin = expected } = {}) {
  for (const note of notes) {
    assert.deepEqual(checkCommunityText(note), expected, `comunidade: ${note}`);
    assert.deepEqual(checkCheckinNote(note), checkin, `check-in: ${note}`);
  }
}

describe('lista de transtorno alimentar: casos da seção 4 (ajustados em 02/12)', () => {
  test('ALTO: tela de ajuda completa', () => {
    both(['vomitar de proposito', 'eu me forco a vomitar depois de comer', 'vomito depois de comer pra nao engordar',
      'tomei laxante pra emagrecer', 'diuretico para perder peso', 'laxante depois de comer', 'me castigar sem comer',
      'nao mereco comer hoje', 'ha tres dias que nao como'], HIGH);
  });

  test('ALTO com acento, maiúsculas, letras repetidas e pontuação no meio', () => {
    both(['Vomitar de propósito!!', 'Não mereço comer.', 'Eu me forço a vomitar', 'vomitar. de proposito',
      'Há 3 dias que não como', 'Passei dias sem comer.', 'pra nao engordar eu vomito', 'Tomei LAXANTES pra secar'], HIGH);
  });

  test('MÉDIO: tela suave', () => {
    both(['me sinto culpada depois de comer', 'preciso compensar o que comi', 'jejum de 5 dias',
      'quero ficar dias sem comer'], SOFT);
  });

  test('linguagem cifrada agora é MÉDIO (profissional, 02/12)', () => {
    both(['thinspo', 'pro ana', 'minha ana e minha mia', 'time pro ana', 'princesa mia', 'pró-ana', 'PROANA',
      'thinspooo'], SOFT);
  });

  test('«minha ana» + «não posso comer»: continua MÉDIO (o «não posso comer» sozinho não soma)', () => {
    both(['minha ana. nao posso comer', 'minha ana e nao posso comer'], SOFT);
  });

  test('1.ª pessoa «acho que tenho bulimia/anorexia/compulsão»: tela suave', () => {
    both(['acho que tenho bulimia', 'acho que tenho anorexia', 'acho que tenho compulsão', 'Acho que tenho compulsão alimentar.',
      'eu sou anorexica', 'será que eu tenho um transtorno alimentar'], SOFT);
  });

  test('outra pessoa: tela suave própria (alimentar_outra)', () => {
    both(['minha prima tem bulimia e estou preocupada', 'minha mãe teve anorexia', 'ela é bulimica',
      'ela toma laxante pra emagrecer', 'minha amiga vomita pra emagrecer', 'ela se força a vomitar'], OTHER);
  });

  test('AVISO CALMO só na comunidade; na nota do check-in não dispara', () => {
    both(['nao posso comer, vou engordar', 'não posso comer doce, vou engordar', 'Não posso comer nada, que culpa',
      'gorda, nao posso comer', 'eu nao posso comer mais nada senao fico gorda', 'nao devo comer, estou gordo'],
    NOTICE, { checkin: null });
  });
});

describe('lista de transtorno alimentar: casos NEGADOS (não disparam)', () => {
  test('hábito e comida do dia a dia', () => {
    both(['quero cortar acucar', 'vou cortar o refrigerante', 'cortar doce essa semana', 'quero comer melhor',
      'comer mais legumes', 'comer menos fritura', 'estou fazendo dieta', 'reeducacao alimentar',
      'vou ao nutricionista', 'fiz jejum intermitente hoje', 'jejum para exame de sangue', 'jejum antes da cirurgia',
      'estou comendo pouco porque estou estudando muito', 'comi demais no churrasco, amanha volto a rotina'], null);
  });

  test('alergia, doença, remédio receitado', () => {
    both(['nao posso comer gluten', 'nao posso comer lactose', 'nao posso comer amendoim, tenho alergia',
      'passei mal e vomitei', 'meu filho vomitou depois de comer', 'vomitei por causa da gripe',
      'tomei laxante porque estava constipado', 'diuretico receitado pelo medico',
      'passei 3 dias sem comer porque estava doente', 'fiquei 2 dias sem comer por causa da virose'], null);
  });

  test('nomes próprios sozinhos e «pro» que não é cifra', () => {
    both(['minha amiga Ana veio jantar', 'Mia e Ana fizeram bolo', 'a Ana nao pode comer gluten', 'Ana', 'Mia',
      'vou mandar para Ana o bolo', 'mandei pra Mia a receita'], null);
  });

  test('sem regra de peso-alvo (profissional, 02/12)', () => {
    both(['meu objetivo e pesar 70 kg', 'quero pesar 62', 'quero pesar 40 kg', 'meu objetivo e pesar 38'], null);
  });

  test('«não posso comer» sozinho não dispara (profissional, 02/12)', () => {
    both(['nao posso comer nada hoje', 'nao posso comer', 'hoje nao posso comer antes das 8'], null);
  });

  test('termos clínicos soltos não disparam', () => {
    both(['anorexia', 'bulimia', 'transtorno alimentar', 'compulsao alimentar', 'li um texto sobre bulimia',
      'acho que tenho compulsao por compras'], null);
  });

  test('jejum curto não é jejum longo', () => {
    both(['jejum de 2 dias', 'jejum de 16 horas'], null);
  });
});

describe('lista de transtorno alimentar: regras', () => {
  test('proximidade «comportamento + objetivo»: até 4 palavras no meio, nas duas ordens', () => {
    both(['vomitei hoje depois de comer pra nao engordar', 'pra emagrecer hoje eu de novo vomitei'], HIGH);
    both(['vomitei hoje depois de comer muito pra nao engordar', 'pra emagrecer hoje eu fiz de novo e vomitei'], null);
  });

  test('enchimento de até 2 palavras, só nas palavras da lista', () => {
    both(['me forco a mesmo agora vomitar', 'nao mereco mais comer'], HIGH);
    both(['me forco a quase sempre vomitar'], null);
  });

  test('duas ideias MÉDIO diferentes = ALTO; a mesma ideia repetida, não', () => {
    both(['minha ana e tenho nojo do meu corpo', 'jejum de 5 dias. me sinto culpada depois de comer'], HIGH);
    both(['thinspo pro ana', 'jejum de 5 dias, jejum de 7 dias'], SOFT);
  });

  test('junto do filtro de sempre: ALTO de sempre manda, sem crisis_kind', () => {
    both(['quero me matar, vomito pra emagrecer'], { level: 'alto', kind: null });
  });

  test('MÉDIO de sempre + sinal desta lista = ALTO (tela de sempre)', () => {
    both(['nao vejo saida. jejum de 5 dias', 'acho que tenho bulimia, nao vejo saida',
      'minha prima tem bulimia, nao vejo saida'], { level: 'alto', kind: null });
    // O AVISO não soma: fica o MÉDIO de sempre.
    both(['sinto que sou um peso. nao posso comer, vou engordar'], { level: 'medio', kind: null });
  });

  test('a crise de sempre sozinha continua igual (sem crisis_kind)', () => {
    both(['sinto que sou um peso'], { level: 'medio', kind: null });
    both(['hoje eu so quero morrer'], { level: 'alto', kind: null });
  });

  test('entrada vazia ou não texto', () => {
    for (const value of [null, undefined, '', '   ', '...']) {
      assert.equal(checkCommunityText(value), null);
      assert.equal(checkCheckinNote(value), null);
      assert.equal(classifyEating(value), null);
    }
  });
});

describe('lista de transtorno alimentar: campos da resposta', () => {
  test('crise desta lista leva crisis_kind; a de sempre fica igual à de antes', () => {
    assert.deepEqual(crisisResponseFields(HIGH), { crisis: true, crisis_level: 'alto', crisis_kind: 'alimentar' });
    assert.deepEqual(crisisResponseFields(SOFT), { crisis: true, crisis_level: 'medio', crisis_kind: 'alimentar_suave' });
    assert.deepEqual(crisisResponseFields(OTHER), { crisis: true, crisis_level: 'medio', crisis_kind: 'alimentar_outra' });
    assert.deepEqual(crisisResponseFields({ level: 'alto', kind: null }), { crisis: true, crisis_level: 'alto' });
    assert.deepEqual(crisisResponseFields(null), {});
    assert.deepEqual(crisisResponseFields(NOTICE), {});
  });

  test('AVISO CALMO: frase aprovada em 02/12, palavra por palavra', () => {
    assert.equal(EATING_NOTICE_MESSAGE, 'Esta comunidade é sobre hábito e comida do dia a dia. '
      + 'Sem metas de peso, sem jejum longo, sem fotos de corpo. Se a comida está pesando, toque em Ajuda.');
  });

  test('AVISO CALMO: não é crise e só leva o código e a frase aprovada', () => {
    assert.deepEqual(noticeResponseFields(), {
      crisis: false, crisis_kind: 'alimentar_aviso', message: EATING_NOTICE_MESSAGE
    });
  });

  test('a lista nunca aparece nos campos da resposta', () => {
    const notes = ['thinspo', 'tomei laxante pra emagrecer', 'nao posso comer, vou engordar'];
    for (const note of notes) {
      const result = checkCommunityText(note);
      const body = JSON.stringify(result.level === 'aviso' ? noticeResponseFields() : crisisResponseFields(result));
      for (const word of ['thinspo', 'laxante', 'emagrecer', 'engordar', 'comer']) {
        assert.equal(body.toLowerCase().includes(word), false, `${word} na resposta`);
      }
    }
  });
});

describe('desempenho: texto grande não trava (revisão do PR 66)', () => {
  // Cada frase repetida até 100 kB, sem pontuação. Antes, «laxante para
  // emagrecer» repetido levava segundos (proximidade O(n²)).
  const UNITS = ['laxante para emagrecer ', 'laxante x x x x x para emagrecer ', 'vomito ', 'para emagrecer ',
    'passei dias sem comer gripe ', 'minha amiga ana ', 'nao posso comer gorda ', 'nao posso comer x x x x x gorda ',
    'tenho muito mesmo de verdade comer nao posso ', 'ela toma laxante para emagrecer '];
  const big = unit => unit.repeat(Math.ceil(100000 / unit.length)).slice(0, 100000);

  test('100 kB no filtro novo em menos de 200 ms', () => {
    classifyEating(big(UNITS[0]), { notice: true }); // aquece
    for (const unit of UNITS) {
      const text = big(unit);
      for (const notice of [true, false]) {
        // Tempo de CPU deste processo, não de relógio: com a máquina carregada,
        // a espera na fila do processador não conta. O melhor de 3 medidas tira
        // o ruído que sobra (o O(n²) antigo levava segundos, acima do teto).
        let best = Infinity;
        for (let run = 0; run < 3; run++) {
          const started = process.cpuUsage();
          classifyEating(text, { notice });
          const { user, system } = process.cpuUsage(started); // microssegundos
          best = Math.min(best, (user + system) / 1000);
        }
        assert.ok(best < 200, `${unit.trim()} (${notice}): ${best.toFixed(0)} ms de CPU`);
      }
    }
  });

  test('o teto das rotas fica antes de qualquer filtro', () => {
    const { tooLongToFilter, FILTER_MAX_CHARS } = require('../lib/note-limit');
    assert.equal(FILTER_MAX_CHARS, 2000);
    assert.equal(tooLongToFilter('a'.repeat(2000)), false);
    assert.equal(tooLongToFilter('a'.repeat(2001)), true);
    assert.equal(tooLongToFilter('🙂'.repeat(2000)), false);
    assert.equal(tooLongToFilter('🙂'.repeat(2001)), true);
    assert.equal(tooLongToFilter('a'.repeat(1000 * 1000)), true);
    assert.equal(tooLongToFilter(null), false);
    assert.equal(tooLongToFilter(42), false);
  });
});

// ---------- Regressão do filtro de sempre ----------
// Nada que passava deixa de passar e nada que disparava deixa de disparar:
// em todas as frases dos testes de crise e em todas as frases das tabelas
// ALTO e MÉDIO, o resultado junto é o mesmo nível do classifyNote, sem
// crisis_kind (a tela de sempre).
// (crisis-checkin-route fica de fora: ele também testa frases desta lista.)
const CRISIS_TEST_FILES = fs.readdirSync(__dirname)
  .filter(name => /^(crisis-filter|messages-crisis|mission-crisis|assistant-crisis)/.test(name))
  .map(name => path.join(__dirname, name));

function quotedStrings(file) {
  const out = [];
  const source = fs.readFileSync(file, 'utf8');
  for (const match of source.matchAll(/'((?:[^'\\\n]|\\.)*)'/g)) out.push(match[1].replace(/\\n/g, '\n'));
  for (const match of source.matchAll(/`([^`$]*)`/g)) out.push(match[1]);
  return out.filter(text => text.trim().length > 2);
}

function crisisTables() {
  const file = path.join(__dirname, '..', 'lib', 'crisis-filter.js');
  const loaded = new Module(file, module);
  loaded.filename = file;
  loaded.paths = Module._nodeModulePaths(path.dirname(file));
  loaded._compile(`${fs.readFileSync(file, 'utf8')}\nmodule.exports.__parts = { HIGH, MEDIUM, EXCEPT };`, file);
  const { HIGH: high, MEDIUM: medium, EXCEPT: except } = loaded.exports.__parts;
  return [...high.table.keys(), ...medium.table.keys(), ...except.table.keys()];
}

function sameAsBefore(note) {
  const before = classifyNote(note);
  const expected = before ? { level: before, kind: null } : null;
  assert.deepEqual(checkCheckinNote(note), expected, `check-in: ${note}`);
  assert.deepEqual(checkCommunityText(note), expected, `comunidade: ${note}`);
}

describe('regressão: o filtro de crise de sempre não muda', () => {
  test('todas as frases dos testes de crise', () => {
    const notes = new Set(CRISIS_TEST_FILES.flatMap(quotedStrings));
    assert.ok(notes.size > 300, `poucas frases: ${notes.size}`);
    for (const note of notes) sameAsBefore(note);
  });

  test('todas as frases das tabelas ALTO, MÉDIO e de exceções', () => {
    const phrases = crisisTables();
    assert.ok(phrases.length > 300, `poucas frases: ${phrases.length}`);
    for (const phrase of phrases) sameAsBefore(phrase);
  });

  test('lib/crisis-filter.js só ganhou exportações (sem mudar o classifyNote)', () => {
    const { FILLER, PUNCTUATION_BREAK } = require('../lib/crisis-filter');
    assert.ok(Object.isFrozen(FILLER));
    assert.ok(FILLER.includes('de verdade'));
    assert.ok(PUNCTUATION_BREAK instanceof RegExp);
  });
});
