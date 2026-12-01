// ============================================
// NEXUS — No máximo 3 missões ativas por pessoa (decisão de 01/12, «Sim nas 3»)
//
// O que conta: as missões pessoais em que a pessoa é a DONA (user_id), com
// status 'active' ou 'waiting' ('waiting' é a missão que acabou de ser
// criada e vira ativa no mesmo pedido, ou uma antiga à espera de par).
// O que não conta (recomendação do Orfeu, documentada no PR):
// - a missão de outra pessoa em que ela entrou como parceira do Duo
//   (partner_id): a missão é de quem convidou;
// - a Maratona da comunidade (community_missions): é do grupo.
// Onde vale: criar missão (POST /api/missions) e aceitar convite de Rival
// sem trazer missão própria (o aceite cria uma missão nova da pessoa).
// Corrida: quem chama trava a linha da pessoa (users ... FOR UPDATE) na
// mesma transação antes de contar e criar.
// ============================================

const ACTIVE_MISSION_LIMIT = 3;

function missionLimitMessage(limit = ACTIVE_MISSION_LIMIT) {
  return `Você já tem ${limit} missões ativas. Termine ou abandone uma para abrir outra.`;
}

function missionLimitBody(limit = ACTIVE_MISSION_LIMIT) {
  return { error: missionLimitMessage(limit), code: 'mission_limit', limit };
}

// Quantas missões ativas a pessoa tem (só as dela).
async function activeOwnMissions(userId, executor) {
  const result = await executor.query(
    `SELECT COUNT(*)::int AS total FROM missions
     WHERE user_id = $1 AND status IN ('active', 'waiting')`,
    [userId]
  );
  return Number(result.rows[0]?.total) || 0;
}

// Pode abrir mais uma? true/false.
async function canOpenMission(userId, executor) {
  return (await activeOwnMissions(userId, executor)) < ACTIVE_MISSION_LIMIT;
}

module.exports = {
  ACTIVE_MISSION_LIMIT,
  missionLimitMessage,
  missionLimitBody,
  activeOwnMissions,
  canOpenMission
};
