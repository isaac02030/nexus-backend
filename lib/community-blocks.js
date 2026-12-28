// Bloquear pessoa na Comunidade (PR 0, 22/12). Reaproveita user_blocks
// (migração 011), a mesma tabela do bloqueio do chat: um bloqueio vale nos
// dois sentidos e nos dois lugares.
//
// - Quem bloqueia e quem é bloqueado deixam de ver posts e comentários um do
//   outro e não podem apoiar nem comentar no conteúdo um do outro.
// - O user_id do autor nunca sai na resposta: o site manda o id do post ou
//   do comentário, e o servidor acha o autor.
// - Antes da 011 (sem a tabela): não há bloqueio, e nada quebra. Só o «sim,
//   a tabela existe» fica guardado; o «não» é conferido de novo.
// - Falha fechada: só a resposta «a tabela não existe» conta como sem
//   bloqueio. Erro de banco na conferência sobe como erro (a rota dá 500),
//   nunca vira uma lista sem filtro.

const { db } = require('./db');

let ready = false;

async function blocksReady(queryable) {
  if (ready) return true;
  // Sem try/catch de propósito: erro aqui não pode virar «sem tabela».
  const res = await queryable.query("SELECT to_regclass('public.user_blocks') IS NOT NULL AS ready");
  ready = !!(res && res.rows && res.rows[0] && res.rows[0].ready === true);
  return ready;
}

// Trecho de SQL: não há bloqueio, em nenhum sentido, entre quem vê e o autor.
// authorCol e viewerParam são nomes fixos do código (nunca vêm do pedido).
function notBlockedSql(authorCol, viewerParam) {
  return `NOT EXISTS (
    SELECT 1 FROM user_blocks ub
    WHERE (ub.blocker_id = ${viewerParam} AND ub.blocked_id = ${authorCol})
       OR (ub.blocker_id = ${authorCol} AND ub.blocked_id = ${viewerParam})
  )`;
}

// «AND <trecho>» quando a tabela existe; senão, nada.
async function andNotBlocked(queryable, authorCol, viewerParam) {
  return (await blocksReady(queryable)) ? `AND ${notBlockedSql(authorCol, viewerParam)}` : '';
}

// Há bloqueio entre as duas pessoas (em qualquer sentido)?
async function blockedEitherWay(queryable, a, b) {
  if (a == null || b == null || Number(a) === Number(b)) return false;
  if (!(await blocksReady(queryable))) return false;
  const res = await queryable.query(
    `SELECT 1 FROM user_blocks
     WHERE (blocker_id = $1 AND blocked_id = $2)
        OR (blocker_id = $2 AND blocked_id = $1)
     LIMIT 1`,
    [Number(a), Number(b)]
  );
  return res.rows.length > 0;
}

// As duas pessoas estão num Duo/Rival ativo agora? (Duo na mesma missão ou
// par por mission_matches com as DUAS missões ativas: concluir a missão não
// encerra o par, mas o site esconde o chat de missão que não está ativa, e
// mandar a pessoa para lá a deixaria sem saída). Bloquear pela Comunidade não encerra par: o chat
// do par ficaria vazio sem o parceiro saber. Nesse caso o bloqueio é recusado
// e a pessoa é mandada ao «Bloquear» do chat, que encerra o par às claras.
async function activePairBetween(queryable, a, b) {
  const res = await queryable.query(
    `SELECT 1 FROM missions m
     WHERE m.status = 'active'
       AND ((m.user_id = $1 AND m.partner_id = $2) OR (m.user_id = $2 AND m.partner_id = $1))
     UNION ALL
     SELECT 1 FROM mission_matches mm
     JOIN missions ma ON ma.id = mm.mission_a_id
     JOIN missions mb ON mb.id = mm.mission_b_id
     WHERE mm.status = 'active'
       AND ma.status = 'active' AND mb.status = 'active'
       AND ((ma.user_id = $1 AND mb.user_id = $2) OR (ma.user_id = $2 AND mb.user_id = $1))
     LIMIT 1`,
    [Number(a), Number(b)]
  );
  return res.rows.length > 0;
}

// «AND <trecho>» para as listas de comunidades e maratonas: some o que foi
// criado por quem EU bloqueei. Só neste sentido: quem foi bloqueado não perde
// de vista uma comunidade em que está. Pelo link, quem já está dentro continua.
async function andCreatorNotBlocked(queryable, creatorCol, viewerParam) {
  if (!(await blocksReady(queryable))) return '';
  return `AND NOT EXISTS (
    SELECT 1 FROM user_blocks ub WHERE ub.blocker_id = ${viewerParam} AND ub.blocked_id = ${creatorCol})`;
}

// ---------- Bloquear (rotas de routes/communities.js e content-reports.js) ----------
const BLOCK_DONE_MESSAGE = 'Pronto. Você não vai mais ver o que essa pessoa publica, e ela não vai ver o que você publica. Para desfazer, vá em Ajustes, Pessoas bloqueadas.';
const BLOCK_OWN_MESSAGE = 'Este conteúdo é seu. Não dá para bloquear a si mesmo.';
const BLOCK_NOT_FOUND_MESSAGE = 'Não encontramos este conteúdo. Ele pode ter sido removido.';
const BLOCK_ACTIVE_PAIR_MESSAGE = 'Vocês estão numa missão juntos. Para bloquear, use “Bloquear” no chat da missão: isso encerra a dupla e o outro lado fica sabendo que acabou.';
const BLOCK_UNAVAILABLE_MESSAGE = 'Ainda não dá para bloquear pessoas. Tente de novo mais tarde.';
const BLOCK_ERROR_MESSAGE = 'Não foi possível bloquear agora. Tente de novo daqui a pouco.';

async function blockAuthor(req, res, authorId) {
  const userId = Number(req.user.userId);
  if (authorId == null) return res.status(404).json({ error: BLOCK_NOT_FOUND_MESSAGE, code: 'not_found' });
  if (Number(authorId) === userId) return res.status(400).json({ error: BLOCK_OWN_MESSAGE, code: 'own_content' });
  if (await activePairBetween(db, userId, authorId)) {
    return res.status(409).json({ error: BLOCK_ACTIVE_PAIR_MESSAGE, code: 'active_pair' });
  }
  await db.query(
    `INSERT INTO user_blocks (blocker_id, blocked_id)
     VALUES ($1, $2)
     ON CONFLICT (blocker_id, blocked_id) DO NOTHING`,
    [userId, Number(authorId)]
  );
  return res.json({ blocked: true, message: BLOCK_DONE_MESSAGE });
}

function blockFailed(res, err) {
  // Sem log: nada do pedido vai para o console.
  if (err && (err.code === '42703' || err.code === '42P01')) return res.status(503).json({ error: BLOCK_UNAVAILABLE_MESSAGE, code: 'unavailable' });
  return res.status(500).json({ error: BLOCK_ERROR_MESSAGE });
}

function resetForTests() {
  ready = false;
}

module.exports = {
  blocksReady, notBlockedSql, andNotBlocked, andCreatorNotBlocked, blockedEitherWay, activePairBetween,
  blockAuthor, blockFailed, BLOCK_NOT_FOUND_MESSAGE, resetForTests
};
