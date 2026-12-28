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

function rankingRef(viewerId, memberId) {
  return crypto.createHmac('sha256', String(process.env.JWT_SECRET))
    .update(`ranking:${Number(viewerId)}:${Number(memberId)}`).digest('hex').slice(0, 24);
}

// Escondido só existe para quem escreveu, como nas telas.
const SOURCES = {
  post: `SELECT p.user_id AS id FROM community_posts p
         WHERE p.id = $1 AND (NOT ${hiddenSql('p')} OR p.user_id = $2)`,
  comment: `SELECT p.user_id AS id FROM community_comments p
            WHERE p.id = $1 AND (NOT ${hiddenSql('p')} OR p.user_id = $2)`,
  community: `SELECT c.created_by AS id, c.created_by, c.is_default FROM communities c WHERE c.id = $1 AND (NOT ${hiddenSql('c')} OR c.created_by = $2)`,
  community_mission: `SELECT cm.created_by AS id, cm.created_by FROM community_missions cm
                      WHERE cm.id = $1 AND (NOT ${hiddenSql('cm')} OR cm.created_by = $2)`
};

// { id, created_by?, is_default? } ou null. created_by só quando a pessoa foi
// achada pelo que criou: é o que diz se aquilo é do Nexus (isOfficial).
async function resolvePerson(queryable, viewerId, body) {
  const { from, id, community } = body;
  if (from === 'ranking') {
    if (typeof id !== 'string' || !/^[0-9a-f]{24}$/.test(id) || typeof community !== 'string') return null;
    const members = await queryable.query(
      `SELECT m.id AS member_id, m.user_id FROM community_members m
       JOIN communities c ON c.id = m.community_id WHERE c.slug = $1`,
      [community]
    );
    const found = members.rows.find((m) => rankingRef(viewerId, m.member_id) === id);
    return found ? { id: Number(found.user_id) } : null;
  }
  const source = typeof from === 'string' && Object.hasOwn(SOURCES, from) ? SOURCES[from] : null;
  const number = typeof id === 'string' && /^[1-9]\d{0,9}$/.test(id) ? Number(id) : id;
  if (!source || !Number.isInteger(number) || number < 1 || number > 2147483647) return null;
  const row = (await queryable.query(source, [number, viewerId])).rows[0];
  if (!row || (row.id == null && row.is_default !== true)) return null;
  return { ...row, id: row.id == null ? null : Number(row.id) };
}

module.exports = { rankingRef, resolvePerson };
