// Nota do check-in quando a missão pede text_note.
//
// Continua palavra de honra: o servidor não vê se a pessoa fez a coisa.
// Só recusa frase vazia demais, frase longa demais, ou frase que não
// parece um relato curto. Sem dicionário e sem pacote novo.
//
// Regra antiga, que esta aqui substitui (só text_note):
//   trim().length < 8  →  «Esta missao exige uma nota curta antes do check-in.»
//   O 8 era o comprimento UTF-16 do JavaScript (String.length), depois do trim.
//   As outras provas não mudam: workout_proof < 8, study_note < 12,
//   artifact_note < 12, com as frases de sempre. self_report não pede nota.
//
// Regra nova:
//   - no mínimo 3 palavras;
//   - no máximo 140 caracteres reais (o mesmo jeito de contar do limite de
//     280 em lib/note-limit.js: um emoji e um «ã» valem 1), depois do trim;
//   - recusa letra ou trecho repetido, e frase sem nenhuma palavra com cara
//     de palavra.
//
// Palavra: pedaço separado por espaço que tem pelo menos uma letra ou um
// número. «li 10 páginas» tem 3 (li, 10, páginas). «li páginas» tem 2 e
// não passa. Pontuação grudada não separa («páginas.» ainda conta).
//
// Limites da heurística (não é um dicionário):
//   - Não sabe se a palavra existe. «li», «ok» e «min» contam, porque têm
//     vogal e pelo menos duas letras diferentes.
//   - Basta uma palavra com cara de palavra. «li asdf páginas» passa.
//   - Fileira reta do teclado, 3 letras ou mais (qwerty, asdf, zxcv, e o
//     inverso), não conta. «poi» cai em «iop» ao contrário e não conta;
//     «comi poi hoje» ainda passa por «comi» e «hoje». Um grupo que não
//     seja fileira reta, como «wasd», pode passar.
//   - Sequência do alfabeto, 3 letras ou mais («abc», «xyz», e o inverso),
//     não conta. Em português isso quase não é palavra.
//   - A mesma letra 3 vezes seguidas («aaa», «kkk», «kkkkkk») recusa.
//     «rr» de «corri» são só duas e passa.
//   - Um trecho de 2 a 6 caracteres repetido 3 vezes seguidas, já sem
//     espaços («abcabcabc», «hahaha»), recusa. «banana» tem «na» duas
//     vezes e passa. «bananana» seria recusada.
//   - Quatro consoantes seguidas na mesma palavra tiram essa palavra da
//     conta. «tungstênio» tem «ngst» e não contaria sozinha. As frases
//     curtas do dia a dia passam («inglês» tem 3 consoantes, «ngl»).
//   - Pouca variedade: 8 letras ou mais e no máximo 2 letras diferentes
//     no texto inteiro («abba abba ab») recusa. Frase normal de português
//     usa mais letras.
//   - Número conta para as 3 palavras, mas não é «palavra real». Por isso
//     «corri 3 km» precisa de «corri».
//
// As frases visíveis daqui são proposta. O código estável é o que o
// cliente deve ler.

const { noteLength } = require('./note-limit');

const TEXT_NOTE_MIN_WORDS = 3;
const TEXT_NOTE_MAX_CHARS = 140;

const TEXT_NOTE_TOO_SHORT_CODE = 'text_note_too_short';
const TEXT_NOTE_TOO_LONG_CODE = 'text_note_too_long';
const TEXT_NOTE_REPEATED_CODE = 'text_note_repeated';
const TEXT_NOTE_NOT_CONCRETE_CODE = 'text_note_not_concrete';
const TEXT_NOTE_SAME_AS_PREVIOUS_CODE = 'text_note_same_as_previous';

const TEXT_NOTE_TOO_SHORT_MESSAGE = 'Conte em poucas palavras o que você fez, como «li 10 páginas».';
const TEXT_NOTE_TOO_LONG_MESSAGE = 'Encurte para até 140 caracteres e conte o que você fez, como «li 10 páginas».';
const TEXT_NOTE_REPEATED_MESSAGE = 'Conte em poucas palavras o que você fez, como «corri 3 km».';
const TEXT_NOTE_NOT_CONCRETE_MESSAGE = 'Conte em poucas palavras o que você fez, como «fiz 20 flexões».';
const TEXT_NOTE_SAME_AS_PREVIOUS_MESSAGE = 'Escreva o que você fez hoje, em poucas palavras, como «estudei inglês 15 min».';

const KEYBOARD_ROWS = Object.freeze(['qwertyuiop', 'asdfghjkl', 'zxcvbnm']);

function problem(code, error) {
  return { error, code };
}

function foldLetters(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLocaleLowerCase('pt-BR')
    .replace(/[^a-z]/g, '');
}

function wordTokens(text) {
  return text.trim().split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token));
}

function hasRepeatedLetterOrFragment(text) {
  const chars = [...text.trim().toLocaleLowerCase('pt-BR').replace(/\s+/g, '')];
  let index = 0;
  while (index < chars.length) {
    let next = index + 1;
    while (next < chars.length && chars[next] === chars[index]) next += 1;
    if (next - index >= 3 && /\p{L}/u.test(chars[index])) return true;
    index = next;
  }
  for (let size = 2; size <= 6; size += 1) {
    for (let start = 0; start + size * 3 <= chars.length; start += 1) {
      const fragment = chars.slice(start, start + size).join('');
      if (!/\p{L}/u.test(fragment)) continue;
      let times = 1;
      while (chars.slice(start + times * size, start + (times + 1) * size).join('') === fragment) {
        times += 1;
      }
      if (times >= 3) return true;
    }
  }
  return false;
}

function isKeyboardWalk(letters) {
  if (letters.length < 3) return false;
  return KEYBOARD_ROWS.some((row) => {
    const reversed = [...row].reverse().join('');
    return row.includes(letters) || reversed.includes(letters);
  });
}

function isAlphabetRun(letters) {
  if (letters.length < 3 || !/^[a-z]+$/.test(letters)) return false;
  let forward = true;
  let backward = true;
  for (let i = 1; i < letters.length; i += 1) {
    const step = letters.charCodeAt(i) - letters.charCodeAt(i - 1);
    if (step !== 1) forward = false;
    if (step !== -1) backward = false;
  }
  return forward || backward;
}

function consonantRun(letters) {
  let longest = 0;
  let current = 0;
  for (const letter of letters) {
    if ('aeiou'.includes(letter)) {
      current = 0;
    } else {
      current += 1;
      if (current > longest) longest = current;
    }
  }
  return longest;
}

function isPlausibleWord(token) {
  const letters = foldLetters(token);
  if (letters.length < 2) return false;
  if (!/[aeiou]/.test(letters)) return false;
  if (new Set(letters).size < 2) return false;
  if (consonantRun(letters) >= 4) return false;
  if (isKeyboardWalk(letters)) return false;
  if (isAlphabetRun(letters)) return false;
  return true;
}

function hasLowLetterVariety(text) {
  const letters = foldLetters(text);
  return letters.length >= 8 && new Set(letters).size <= 2;
}

// null se a nota pode seguir. Senão { error, code }, sempre para um 400.
function validateTextNote(note) {
  const text = typeof note === 'string' ? note.trim() : '';
  if (!text) return problem(TEXT_NOTE_TOO_SHORT_CODE, TEXT_NOTE_TOO_SHORT_MESSAGE);
  if (noteLength(text) > TEXT_NOTE_MAX_CHARS) {
    return problem(TEXT_NOTE_TOO_LONG_CODE, TEXT_NOTE_TOO_LONG_MESSAGE);
  }
  if (hasRepeatedLetterOrFragment(text)) {
    return problem(TEXT_NOTE_REPEATED_CODE, TEXT_NOTE_REPEATED_MESSAGE);
  }
  if (wordTokens(text).length < TEXT_NOTE_MIN_WORDS) {
    return problem(TEXT_NOTE_TOO_SHORT_CODE, TEXT_NOTE_TOO_SHORT_MESSAGE);
  }
  if (hasLowLetterVariety(text) || !wordTokens(text).some(isPlausibleWord)) {
    return problem(TEXT_NOTE_NOT_CONCRETE_CODE, TEXT_NOTE_NOT_CONCRETE_MESSAGE);
  }
  return null;
}

// Cópia do check-in anterior: ignora maiúsculas e espaços nas pontas.
// Espaço no meio e acento continuam diferentes.
function sameTextNote(left, right) {
  const fold = (value) => String(value || '').trim().toLocaleLowerCase('pt-BR');
  return fold(left) === fold(right);
}

module.exports = {
  TEXT_NOTE_MIN_WORDS,
  TEXT_NOTE_MAX_CHARS,
  TEXT_NOTE_TOO_SHORT_CODE,
  TEXT_NOTE_TOO_LONG_CODE,
  TEXT_NOTE_REPEATED_CODE,
  TEXT_NOTE_NOT_CONCRETE_CODE,
  TEXT_NOTE_SAME_AS_PREVIOUS_CODE,
  TEXT_NOTE_TOO_SHORT_MESSAGE,
  TEXT_NOTE_TOO_LONG_MESSAGE,
  TEXT_NOTE_REPEATED_MESSAGE,
  TEXT_NOTE_NOT_CONCRETE_MESSAGE,
  TEXT_NOTE_SAME_AS_PREVIOUS_MESSAGE,
  validateTextNote,
  sameTextNote,
  wordTokens
};
