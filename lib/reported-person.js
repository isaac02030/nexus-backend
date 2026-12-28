// ============================================
// NEXUS — Achar a pessoa por onde ela apareceu, para denunciar ou bloquear
//
// O site nunca recebe nem manda o número de uma pessoa. Manda de onde a viu:
//   { from: 'post' | 'comment' | 'community' | 'community_mission', id }
//   { from: 'ranking', community: <slug>, id: <person_ref> }
//
// person_ref: o ranking não tem um conteúdo com id. O código sai do número da
// PARTICIPAÇÃO na comunidade e de quem está olhando, com o segredo do servidor.
// Assim ele não diz quem é, não se adivinha (não dá para varrer 1, 2, 3 e ler os
// nomes na lista de bloqueios) e a mesma pessoa tem um código diferente para
// cada um que olha e em cada comunidade. Nada a mais no banco. Deixa de valer se
// a pessoa sai da comunidade ou se o JWT_SECRET muda: a tela abre de novo.
// ============================================
const crypto = require('crypto');
const { hiddenSql } = require('./hidden-content');
const { blockedEitherWay } = require('./community-blocks');

function rankingRef(viewerId, memberId) {
  return crypto.createHmac('sha256', String(process.env.JWT_SECRET))
    .update(`ranking:${Number(viewerId)}:${Number(memberId)}`).digest('hex').slice(0, 24);
}

// Só o que quem pede consegue ver, como nas telas: escondido não existe para os
// outros, comentário some junto com o post, e comunidade escondida só existe
// para quem está dentro. $1 é o item, $2 é quem pede.
const inside = (c) => `(NOT ${hiddenSql(c)} OR ${c}.created_by = $2 OR EXISTS (
  SELECT 1 FROM community_members me WHERE me.community_id = ${c}.id AND me.user_id = $2))`;
const SOURCES = {
  post: `SELECT p.user_id AS id FROM community_posts p JOIN communities c ON c.id = p.community_id
         WHERE p.id = $1 AND (NOT ${hiddenSql('p')} OR p.user_id = $2) AND ${inside('c')}`,
  comment: `SELECT k.user_id AS id FROM community_comments k
            JOIN community_posts p ON p.id = k.post_id JOIN communities c ON c.id = p.community_id
            WHERE k.id = $1 AND (NOT ${hiddenSql('k')} OR k.user_id = $2) AND NOT ${hiddenSql('p')} AND ${inside('c')}`,
  community: `SELECT c.created_by AS id, c.created_by, c.is_default FROM communities c WHERE c.id = $1 AND ${inside('c')}`,
  community_mission: `SELECT cm.created_by AS id, cm.created_by FROM community_missions cm JOIN communities c ON c.id = cm.community_id
                      WHERE cm.id = $1 AND ${inside('c')} AND (NOT ${hiddenSql('cm')} OR cm.created_by = $2 OR EXISTS (
                        SELECT 1 FROM community_mission_participants mp WHERE mp.community_mission_id = cm.id AND mp.user_id = $2))`,
  // A consulta traz os membros; o código se confere em resolvePerson.
  ranking: `SELECT m.id AS member_id, m.user_id AS id FROM community_members m
            JOIN communities c ON c.id = m.community_id WHERE c.slug = $1 AND ${inside('c')}`
};

// { id, source, created_by?, is_default? } ou null. created_by só quando a
// pessoa foi achada pelo que criou: é o que diz se aquilo é do Nexus.
async function resolvePerson(queryable, viewerId, body) {
  const { from, id, community } = body;
  if (typeof from !== 'string' || !Object.hasOwn(SOURCES, from)) return null;
  let key = typeof id === 'string' && /^[1-9]\d{0,9}$/.test(id) ? Number(id) : id;
  if (from === 'ranking') {
    if (typeof id !== 'string' || !/^[0-9a-f]{24}$/.test(id) || typeof community !== 'string') return null;
    key = community;
  } else if (!Number.isInteger(key) || key < 1 || key > 2147483647) return null;
  const { rows } = await queryable.query(SOURCES[from], [key, viewerId]);
  const row = from === 'ranking' ? rows.find((m) => rankingRef(viewerId, m.member_id) === id) : rows[0];
  if (!row || (row.id == null && row.is_default !== true)) return null;
  const { member_id: _, ...found } = row;
  return { ...found, id: row.id == null ? null : Number(row.id), source: from, source_id: from === 'ranking' ? null : key };
}

// Post, comentário e ranking somem entre quem se bloqueou (nos dois sentidos):
// ali não há o que denunciar. Bloquear de novo não passa por aqui.
async function hiddenByBlock(queryable, viewerId, found) {
  return ['post', 'comment', 'ranking'].includes(found.source) && blockedEitherWay(queryable, viewerId, found.id);
}

module.exports = { rankingRef, resolvePerson, hiddenByBlock };
