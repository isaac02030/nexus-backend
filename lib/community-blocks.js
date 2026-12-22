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

function resetForTests() {
  ready = false;
}

module.exports = { blocksReady, notBlockedSql, andNotBlocked, blockedEitherWay, activePairBetween, resetForTests };
