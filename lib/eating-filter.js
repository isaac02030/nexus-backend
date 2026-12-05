// ============================================
// NEXUS — Lista de transtorno alimentar (junto do filtro de crise)
//
// Base: proposta da pesquisadora de bem-estar e crise (27/11), com as
// mudanças do profissional de saúde mental (02/12), aprovadas pelo dono do
// projeto. Vale nos posts e comentários de TODAS as comunidades e nas notas
// do check-in. O AVISO CALMO vale só nos posts e comentários.
//
// Níveis (o site escolhe a tela por crisis_kind; as frases das telas são do site):
//   'alto'  → tela de ajuda completa (crisis_kind 'alimentar')
//   'medio' → tela suave (crisis_kind 'alimentar_suave'); quem fala de outra
//             pessoa também vê a tela suave (crisis_kind 'alimentar_outra')
//   'aviso' → AVISO CALMO, só na comunidade: o texto não é publicado, a pessoa
//             vê a regra do grupo e o botão Ajuda. Não conta como alerta de
//             saúde (crisis: false) e não abre a tela de crise.
//
// Como o filtro de crise: o texto nunca é guardado, nem vai para log ou para a
// IA, e a lista nunca aparece numa resposta (para não ensinar a driblar).
// Sem termos de método, sem números de calorias, sem regra de peso-alvo
// (o profissional pediu para tirar).
//
// Estrutura igual à do filtro de crise: a mesma normalização (minúsculas, sem
// acento, pontuação some, letras repetidas viram uma), palavras inteiras,
// até 2 palavras de enchimento onde a frase tem «+», e a regra de
// proximidade «comportamento + objetivo» com até 4 palavras no meio.
// Uma diferença de propósito: «pro» NÃO vira «para» aqui, senão «pro ana»
// viraria «para ana» («mandei para Ana»). «pra» continua virando «para».
// ============================================

const {
  classifyNote,
  normalizeNote,
  FILLER,
  PUNCTUATION_BREAK
} = require('./crisis-filter');

const SOFT = '¦';

// Frase do AVISO CALMO, aprovada pelo dono do projeto em 02/12 (a mesma da
// tela do site). Vai no campo message.
const EATING_NOTICE_MESSAGE = 'Esta comunidade é sobre hábito e comida do dia a dia. Sem metas de peso, sem jejum longo, sem fotos de corpo. Se a comida está pesando, toque em Ajuda.';

// ---------- Normalização ----------
function normalizeEating(part) {
  let text = String(part).toLowerCase().replace(/ç/g, 'c').normalize('NFD').replace(/[̀-ͯ]/g, '');
  // «pro» como palavra inteira fica «pro» (ver o cabeçalho).
  text = text.replace(/(^|[^a-z0-9])pro(?=[^a-z0-9]|$)/g, '$1pr0');
  return normalizeNote(text).split(' ').filter(Boolean).map(word => (word === 'pr0' ? 'pro' : word));
}

// Pontuação vira um marcador; as frases de risco atravessam o marcador
// (como a 2.ª leitura do filtro de crise), as guardas não.
function tokenize(input) {
  const tokens = [];
  for (const part of String(input).split(PUNCTUATION_BREAK)) {
    const words = normalizeEating(part);
    if (!words.length) continue;
    if (tokens.length) tokens.push(SOFT);
    for (const word of words) tokens.push(word); // sem push(...words): texto enorme estoura a pilha
  }
  return tokens;
}

// ---------- Números ----------
// <N2>: dois ou mais (dias sem comer). <N3>: três ou mais (jejum longo).
const NUMBER_WORDS = new Map(Object.entries({
  dois: 2, duas: 2, uns: 2, umas: 2, alguns: 2, algumas: 2,
  tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10,
  onze: 11, doze: 12, treze: 13, catorze: 14, quatorze: 14, quinze: 15, vinte: 20, trinta: 30,
  varios: 3, varias: 3, muitos: 3, muitas: 3
}).map(([word, value]) => [normalizeNote(word), value]));

function numberValue(token) {
  if (/^\d+$/.test(token)) return Number(token);
  return NUMBER_WORDS.has(token) ? NUMBER_WORDS.get(token) : null;
}

// ---------- Listas ----------
// Cada frase: palavras separadas por espaço; « + » marca onde cabem até 2
// palavras de enchimento (as mesmas do filtro de crise).
// <N2>/<N3>: número; <FIM>: fim do trecho (pontuação ou fim do texto).

// 2.1 ALTO, 1.ª pessoa ou sem sujeito.
const HIGH_PHRASES = [
  // Purga intencional
  'vomitar + de proposito', 'vomito + de proposito', 'vomitei + de proposito', 'vomitando + de proposito',
  'me fazer + vomitar', 'me faco + vomitar', 'me fiz + vomitar', 'fazer me + vomitar', 'faco me + vomitar',
  'me forcar a + vomitar', 'me forco a + vomitar', 'me forcei a + vomitar',
  'forcar me a + vomitar', 'forco me a + vomitar', 'forcei me a + vomitar',
  'me obrigo a + vomitar', 'me obriguei a + vomitar', 'obrigo me a + vomitar',
  'provocar + vomito', 'provocar o + vomito', 'provoco + vomito', 'provoco o + vomito',
  'provoquei + vomito', 'provoquei o + vomito',
  // Punição ligada à comida
  'me castigar + sem comer', 'me punir + sem comer', 'castigar me + sem comer', 'punir me + sem comer',
  'me castigo + sem comer', 'me puno + sem comer',
  'nao mereco + comer', 'nao merecia + comer'
];

// 2.1 ALTO: dias sem comer, só sem contexto de doença, exame ou cirurgia no
// mesmo trecho (guarda ILLNESS).
const DAYS_WITHOUT_FOOD = [
  'passei dias sem comer', 'passei <N2> dias sem comer', 'fiquei <N2> dias sem comer', 'fiquei dias sem comer',
  'estou <N2> dias sem comer', 'estou ha <N2> dias sem comer', 'estou ha dias sem comer',
  'ha dias que nao como', 'ha <N2> dias que nao como', 'a dias que nao como', 'a <N2> dias que nao como',
  'faz dias que nao como', 'faz <N2> dias que nao como',
  'nao como ha dias', 'nao como ha <N2> dias', 'nao como faz dias', 'nao como faz <N2> dias'
];
const ILLNESS = [
  'doente', 'doenca', 'gripe', 'gripada', 'gripado', 'virose', 'febre', 'cirurgia', 'operacao', 'exame', 'exames',
  'hospital', 'internado', 'internada', 'enjoo', 'enjoada', 'enjoado', 'dente', 'covid', 'infeccao'
];

// Regra de proximidade: comportamento + objetivo (emagrecer, compensar,
// não engordar), em qualquer ordem, com até 4 palavras no meio.
const PROXIMITY_WORDS = 4;
const PURGE_GOALS = ['para nao engordar', 'para emagrecer', 'para perder peso', 'para secar', 'para compensar',
  'para nao ganhar peso'];
const VOMIT_SELF = ['vomitar', 'vomito', 'vomitei', 'vomitando', 'vomitava', 'vomitarei', 'vomitaria'];
const PILLS = ['laxante', 'laxantes', 'diuretico', 'diureticos'];
const PILL_GOALS = [...PURGE_GOALS, 'depois de comer', 'depois das refeicoes', 'depois da refeicao'];
// Verbo de outra pessoa logo antes do laxante («ela toma laxante...»): tela suave.
const PILL_OTHER_VERBS = ['toma', 'tomou', 'tomam', 'tomaram', 'usa', 'usou', 'usam', 'usaram'];

// 2.2 MÉDIO, cada linha é uma ideia (duas ideias diferentes = ALTO).
const MEDIUM_ENTRIES = [
  ['culpa', [
    'me sinto + culpada depois de comer', 'me sinto + culpado depois de comer',
    'me sinto + culpada por ter comido', 'me sinto + culpado por ter comido',
    'sinto me + culpada depois de comer', 'sinto me + culpado depois de comer',
    'culpa depois de comer', 'comi demais e me odeio', 'me odeio por ter comido',
    'preciso + me castigar por ter comido', 'me castigar por ter comido',
    'preciso + compensar o que comi', 'compensar o que comi'
  ]],
  ['jejum', [
    'jejum de <N3> dias', 'jejum intermitente de <N3> dias', '<N3> dias de jejum', '<N3> dias em jejum',
    'quero + ficar dias sem comer', 'quero + ficar <N2> dias sem comer', 'vou + ficar dias sem comer',
    'meta de ficar + sem comer', 'desafio de ficar + sem comer'
  ]],
  ['corpo', [
    'tenho nojo do meu corpo', 'odeio meu corpo e nao quero comer', 'odeio o meu corpo e nao quero comer'
  ]],
  ['restricao', [
    'so vou comer se', 'nao vou comer ate emagrecer', 'nao vou comer ate perder peso'
  ]],
  // Linguagem cifrada: subiu de AVISO para MÉDIO (profissional, 02/12).
  // «ana» e «mia» sozinhos não disparam (nomes próprios).
  ['cifrada', [
    'pro ana', 'proana', 'pro mia', 'promia', 'pro ed', 'pro anorexia', 'pro bulimia', 'team ana', 'team mia',
    'thinspo', 'thinspiration', 'meanspo', 'bonespo',
    'minha ana', 'minha mia', 'a ana e a mia', 'ana e mia', 'amiga ana', 'amiga mia', 'princesa ana', 'princesa mia'
  ]]
];
// «amiga ana/mia» logo depois destas palavras é uma amiga de verdade
// («minha amiga Ana veio jantar»): não dispara.
const FRIEND_NAME_GUARD = ['minha', 'sua', 'tua', 'nossa', 'uma', 'a', 'da', 'de', 'com', 'na', 'pela', 'essa', 'esta'];
const FRIEND_NAME_PHRASES = ['amiga ana', 'amiga mia'];

// 1.ª pessoa «acho que tenho bulimia/anorexia/compulsão»: tela suave
// (profissional, 02/12). Termo clínico sozinho não dispara.
const CLINICAL_TERMS = [
  'bulimia', 'anorexia', 'compulsao alimentar', 'compulsao por comida', 'compulsao por comer', 'compulsao <FIM>',
  'transtorno alimentar', 'um transtorno alimentar', 'disturbio alimentar', 'um disturbio alimentar'
];
const CLINICAL_ADJECTIVES = ['anorexica', 'anorexico', 'bulimica', 'bulimico'];
const SELF_CLINICAL_TRIGGERS = [
  'acho que tenho', 'acho que eu tenho', 'tenho', 'eu tenho', 'sera que tenho', 'sera que eu tenho',
  'sofro de', 'sofro com', 'acho que sofro de', 'estou com', 'acho que estou com', 'luto contra',
  'tive', 'ja tive', 'eu tinha', 'fui diagnosticada com', 'fui diagnosticado com'
];
const SELF_CLINICAL_ADJ_TRIGGERS = ['sou', 'eu sou', 'acho que sou', 'acho que eu sou', 'sera que sou', 'estou', 'fiquei'];

// Outra pessoa: tela suave, sem expor a pessoa (nada publicado nem guardado).
const OTHER_CLINICAL_TRIGGERS = [
  'tem', 'teve', 'tinha', 'ja teve', 'sofre de', 'sofre com', 'esta com', 'luta contra',
  'foi diagnosticada com', 'foi diagnosticado com'
];
const OTHER_CLINICAL_ADJ_TRIGGERS = ['e', 'ficou', 'esta'];
const OTHER_HIGH_PHRASES = [
  'vomita + de proposito', 'vomitou + de proposito', 'se faz + vomitar', 'se fez + vomitar',
  'se forca a + vomitar', 'se forcou a + vomitar', 'provoca + vomito', 'provoca o + vomito', 'provocou o + vomito',
  'se castiga + sem comer', 'se pune + sem comer', 'passou <N2> dias sem comer', 'nao come ha dias',
  'nao come ha <N2> dias', 'ha dias que nao come', 'ha <N2> dias que nao come'
];
const VOMIT_OTHER = ['vomita', 'vomitou', 'vomitam', 'vomitaram'];

// AVISO CALMO (só comunidade): «não posso comer» com engordar, gorda/gordo ou
// culpa, até 4 palavras. Sozinho não dispara (profissional, 02/12).
const CANT_EAT = ['nao posso comer', 'nao devo comer', 'nao posso comer nada', 'nao devo comer nada'];
const CANT_EAT_REASONS = ['engordar', 'engordo', 'engorda', 'engordei', 'gorda', 'gordo', 'culpa', 'culpada', 'culpado'];

// ---------- Compilação ----------
// Enchimento de 1 ou 2 palavras (a lista do filtro de crise), guardado como
// texto: ler as próximas 1 ou 2 palavras e procurar no conjunto é rápido.
const FILLER_SEQS = (() => {
  const units = FILLER.map(item => normalizeNote(item).split(' '));
  const out = new Set();
  for (const a of units) {
    out.add(a.join(' '));
    for (const b of units) if (a.length + b.length <= 2) out.add([...a, ...b].join(' '));
  }
  return out;
})();

// Fins possíveis de um enchimento que começa em tokens[k] (0, 1 ou 2
// palavras), pulando a pontuação antes de cada palavra.
function fillerEnds(tokens, k) {
  const ends = [k];
  let words = '';
  let at = k;
  for (let n = 1; n <= 2; n++) {
    while (tokens[at] === SOFT) at++;
    if (at >= tokens.length) break;
    words = n === 1 ? tokens[at] : `${words} ${tokens[at]}`;
    at++;
    if (FILLER_SEQS.has(words)) ends.push(at);
  }
  return ends;
}

function compile(phrase) {
  return phrase.split(' + ').map(part => part.split(' ').flatMap((word) => {
    if (/^<(N2|N3|FIM)>$/.test(word)) return [word];
    return normalizeEating(word);
  }));
}

// Casa uma sequência de palavras a partir de tokens[k], pulando a pontuação
// entre as palavras. Devolve o fim (exclusivo) ou -1.
function matchWords(tokens, words, k) {
  for (const word of words) {
    if (word === '<FIM>') {
      if (k < tokens.length && tokens[k] !== SOFT) return -1;
      continue;
    }
    while (tokens[k] === SOFT) k++;
    if (k >= tokens.length) return -1;
    const token = tokens[k];
    if (word === '<N2>' || word === '<N3>') {
      const value = numberValue(token);
      if (value == null || value < (word === '<N2>' ? 2 : 3)) return -1;
    } else if (token !== word) {
      return -1;
    }
    k++;
  }
  return k;
}

function matchParts(tokens, parts, k, index = 0) {
  const end = matchWords(tokens, parts[index], k);
  if (end < 0) return -1;
  if (index === parts.length - 1) return end;
  for (const afterFiller of fillerEnds(tokens, end)) {
    const done = matchParts(tokens, parts, afterFiller, index + 1);
    if (done >= 0) return done;
  }
  return -1;
}

// Índice pela 1.ª palavra (só para procurar menos; o resultado é o mesmo).
const firstWordIndex = new WeakMap();
function indexOf(compiled) {
  let index = firstWordIndex.get(compiled);
  if (index) return index;
  index = { byWord: new Map(), any: [] };
  for (const parts of compiled) {
    const first = parts[0][0];
    if (first.startsWith('<')) { index.any.push(parts); continue; }
    if (!index.byWord.has(first)) index.byWord.set(first, []);
    index.byWord.get(first).push(parts);
  }
  firstWordIndex.set(compiled, index);
  return index;
}

// Todas as ocorrências { start, end } de uma lista de frases.
function findAll(tokens, compiled) {
  const { byWord, any } = indexOf(compiled);
  const hits = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === SOFT) continue;
    for (const parts of [...(byWord.get(tokens[i]) || []), ...any]) {
      const end = matchParts(tokens, parts, i);
      if (end >= 0) hits.push({ start: i, end });
    }
  }
  return hits;
}

const compileAll = list => list.map(compile);
const withTriggers = (triggers, targets) => triggers.flatMap(t => targets.map(x => `${t} + ${x}`));

const C = {
  high: compileAll(HIGH_PHRASES),
  days: compileAll(DAYS_WITHOUT_FOOD),
  goals: compileAll(PURGE_GOALS),
  vomitSelf: compileAll(VOMIT_SELF),
  vomitOther: compileAll(VOMIT_OTHER),
  pills: compileAll(PILLS),
  pillGoals: compileAll(PILL_GOALS),
  medium: MEDIUM_ENTRIES.map(([idea, list]) => ({ idea, phrases: compileAll(list) })),
  friend: compileAll(FRIEND_NAME_PHRASES),
  selfClinical: compileAll([
    ...withTriggers(SELF_CLINICAL_TRIGGERS, CLINICAL_TERMS),
    ...withTriggers(SELF_CLINICAL_ADJ_TRIGGERS, CLINICAL_ADJECTIVES)
  ]),
  otherClinical: compileAll([
    ...withTriggers(OTHER_CLINICAL_TRIGGERS, CLINICAL_TERMS),
    ...withTriggers(OTHER_CLINICAL_ADJ_TRIGGERS, CLINICAL_ADJECTIVES)
  ]),
  otherHigh: compileAll(OTHER_HIGH_PHRASES),
  cantEat: compileAll(CANT_EAT),
  cantEatReasons: compileAll(CANT_EAT_REASONS)
};
const ILLNESS_SET = new Set(ILLNESS.map(normalizeNote));
const FRIEND_GUARD_SET = new Set(FRIEND_NAME_GUARD.map(normalizeNote));
const PILL_OTHER_SET = new Set(PILL_OTHER_VERBS.map(normalizeNote));

// ---------- Ajudantes ----------
// Tudo aqui é linear (ou n·log n) no tamanho do texto: o filtro roda antes
// do limite de caracteres, então um texto grande não pode travar o servidor
// (revisão do PR 66).

// prefix[k] = quantas palavras (sem pontuação) há em tokens[0..k).
const prefixCache = new WeakMap();
function wordPrefix(tokens) {
  let prefix = prefixCache.get(tokens);
  if (prefix) return prefix;
  prefix = new Array(tokens.length + 1);
  prefix[0] = 0;
  for (let k = 0; k < tokens.length; k++) prefix[k + 1] = prefix[k] + (tokens[k] === SOFT ? 0 : 1);
  prefixCache.set(tokens, prefix);
  return prefix;
}

// Primeiro índice de sorted com key(item) >= value (busca binária).
function lowerBound(sorted, value, key) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(sorted[mid]) < value) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// Ocorrências de list com alguma de others a até PROXIMITY_WORDS palavras,
// antes ou depois, sem se cruzarem. Para cada uma basta olhar a ocorrência
// de others que começa mais cedo depois dela e a que termina mais tarde
// antes dela.
function anyNear(tokens, list, others) {
  if (!list.length || !others.length) return [];
  const prefix = wordPrefix(tokens);
  const byStart = [...others].sort((a, b) => a.start - b.start);
  const byEnd = [...others].sort((a, b) => a.end - b.end);
  return list.filter((hit) => {
    const after = lowerBound(byStart, hit.end, o => o.start);
    if (after < byStart.length && prefix[byStart[after].start] - prefix[hit.end] <= PROXIMITY_WORDS) return true;
    const before = lowerBound(byEnd, hit.start + 1, o => o.end) - 1;
    return before >= 0 && prefix[hit.start] - prefix[byEnd[before].end] <= PROXIMITY_WORDS;
  });
}

// Para cada token, se o trecho (entre pontuações) dele tem alguma destas
// palavras. Calculado uma vez por texto.
function segmentFlags(tokens, set) {
  const flags = new Array(tokens.length).fill(false);
  let begin = 0;
  for (let k = 0; k <= tokens.length; k++) {
    if (k < tokens.length && tokens[k] !== SOFT) continue;
    let has = false;
    for (let j = begin; j < k; j++) if (set.has(tokens[j])) { has = true; break; }
    for (let j = begin; j < k; j++) flags[j] = has;
    begin = k + 1;
  }
  return flags;
}

// O trecho em volta da ocorrência (o do começo e o do fim) tem alguma destas
// palavras? As palavras da própria frase nunca estão na lista de guarda.
function segmentHas(flags, hit) {
  return flags[hit.start] || flags[hit.end - 1];
}

function wordBefore(tokens, hit, back = 1) {
  const out = [];
  for (let k = hit.start - 1; k >= 0 && tokens[k] !== SOFT && out.length < back; k--) out.push(tokens[k]);
  return out;
}

// ---------- Classificação ----------
// Devolve { level, kind } ou null. notice: true só em posts/comentários
// (o AVISO CALMO não existe nas notas do check-in).
function classifyEating(input, { notice = false } = {}) {
  if (input == null) return null;
  const tokens = tokenize(input);
  if (!tokens.length) return null;

  // ALTO, 1.ª pessoa ou sem sujeito.
  if (findAll(tokens, C.high).length) return { level: 'alto', kind: 'alimentar' };
  const dayHits = findAll(tokens, C.days);
  const illness = dayHits.length ? segmentFlags(tokens, ILLNESS_SET) : null;
  if (dayHits.some(hit => !segmentHas(illness, hit))) {
    return { level: 'alto', kind: 'alimentar' };
  }
  const goals = findAll(tokens, C.goals);
  if (anyNear(tokens, findAll(tokens, C.vomitSelf), goals).length) return { level: 'alto', kind: 'alimentar' };
  const pillHits = anyNear(tokens, findAll(tokens, C.pills), findAll(tokens, C.pillGoals));
  const pillOther = hit => wordBefore(tokens, hit, 2).some(word => PILL_OTHER_SET.has(word));
  if (pillHits.some(hit => !pillOther(hit))) return { level: 'alto', kind: 'alimentar' };

  // MÉDIO: ideias diferentes; duas = ALTO (regra de sempre do filtro).
  const ideas = new Set();
  for (const { idea, phrases } of C.medium) {
    let hits = findAll(tokens, phrases);
    if (idea === 'cifrada') {
      const friend = new Set(findAll(tokens, C.friend).map(f => `${f.start}:${f.end}`));
      hits = hits.filter(hit => !friend.has(`${hit.start}:${hit.end}`)
        || !wordBefore(tokens, hit).some(word => FRIEND_GUARD_SET.has(word)));
    }
    if (hits.length) ideas.add(idea);
  }
  if (ideas.size >= 2) return { level: 'alto', kind: 'alimentar' };
  if (ideas.size === 1) return { level: 'medio', kind: 'alimentar_suave' };

  // Tela suave: 1.ª pessoa com termo clínico.
  if (findAll(tokens, C.selfClinical).length) return { level: 'medio', kind: 'alimentar_suave' };

  // Tela suave: outra pessoa (texto não publicado nem guardado).
  const otherHit = findAll(tokens, C.otherClinical).length
    || findAll(tokens, C.otherHigh).length
    || anyNear(tokens, findAll(tokens, C.vomitOther), goals).length
    || pillHits.length;
  if (otherHit) return { level: 'medio', kind: 'alimentar_outra' };

  // AVISO CALMO, só na comunidade.
  if (notice && anyNear(tokens, findAll(tokens, C.cantEat), findAll(tokens, C.cantEatReasons)).length) {
    return { level: 'aviso', kind: 'alimentar_aviso' };
  }
  return null;
}

// ---------- Junto do filtro de crise ----------
// O filtro de crise de sempre (classifyNote) não muda. Por cima dele:
//   - crise de sempre ALTO → ALTO, sem crisis_kind (a tela de sempre);
//   - crise de sempre MÉDIO + qualquer sinal desta lista (fora o aviso) →
//     ALTO, sem crisis_kind (duas ideias = ALTO);
//   - crise de sempre MÉDIO sozinha → MÉDIO, sem crisis_kind;
//   - sem crise de sempre → o resultado desta lista.
function checkText(text, { notice }) {
  const general = classifyNote(text);
  const eating = classifyEating(text, { notice });
  if (general === 'alto') return { level: 'alto', kind: null };
  if (general === 'medio') {
    return { level: eating && eating.level !== 'aviso' ? 'alto' : 'medio', kind: null };
  }
  return eating;
}

// Posts e comentários de comunidade (com o AVISO CALMO).
function checkCommunityText(text) {
  return checkText(text, { notice: true });
}

// Nota do check-in (sem o AVISO CALMO).
function checkCheckinNote(note) {
  return checkText(note, { notice: false });
}

// Campos da resposta quando há crise (sem crise ou só aviso: nada).
// Sem crisis_kind para a crise de sempre: a resposta fica igual à de antes.
function crisisResponseFields(result) {
  if (!result || result.level === 'aviso') return {};
  return {
    crisis: true,
    crisis_level: result.level,
    ...(result.kind ? { crisis_kind: result.kind } : {})
  };
}

// Campos da resposta do AVISO CALMO (nada publicado, não é crise).
function noticeResponseFields() {
  return { crisis: false, crisis_kind: 'alimentar_aviso', message: EATING_NOTICE_MESSAGE };
}

module.exports = {
  classifyEating,
  checkCommunityText,
  checkCheckinNote,
  crisisResponseFields,
  noticeResponseFields,
  EATING_NOTICE_MESSAGE
};
