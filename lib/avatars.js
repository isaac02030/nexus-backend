// ============================================
// NEXUS — Desenho do perfil (migração 029; moedas e perfil, PR A)
//
// Só 8 chaves fixas ou vazio (sem desenho: o site mostra a inicial).
// Nunca URL, nunca foto. O desenho sai só onde o nome já sai (posts,
// comentários, ranking, conversa e placar), sem id novo de ninguém.
//
// Sem a 029 a leitura usa to_jsonb e volta vazio: nada quebra.
// ============================================

const AVATAR_KEYS = Object.freeze(['gato', 'barco', 'xicara', 'bicicleta', 'regador', 'pipa', 'cacto', 'peixe']);
const AVATAR_SET = new Set(AVATAR_KEYS);

// Expressão SQL que lê o desenho de uma linha de users (alias). Em consulta
// com GROUP BY, repita a mesma expressão no GROUP BY.
function avatarSql(alias) {
  if (!/^[a-z][a-z0-9_]*$/.test(alias)) throw new Error('alias inválido');
  return `(to_jsonb(${alias}) ->> 'avatar_key')`;
}

// Só devolve chave conhecida; qualquer outra coisa vira null.
function cleanAvatar(value) {
  return typeof value === 'string' && AVATAR_SET.has(value) ? value : null;
}

// Corpo do PUT: { avatar: 'gato' } ou { avatar: null }. Texto vazio = sem desenho.
function parseAvatarBody(body) {
  if (!body || typeof body !== 'object' || !Object.prototype.hasOwnProperty.call(body, 'avatar')) {
    return { ok: false };
  }
  const v = body.avatar;
  if (v === null || v === '') return { ok: true, avatar: null };
  if (typeof v === 'string' && AVATAR_SET.has(v)) return { ok: true, avatar: v };
  return { ok: false };
}

module.exports = { AVATAR_KEYS, avatarSql, cleanAvatar, parseAvatarBody };
