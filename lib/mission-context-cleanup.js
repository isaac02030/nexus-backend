// ============================================
// NEXUS — Apagar o contexto da missão quando ela termina
//
// Decisão de 01/12 (privacidade da IA com o Claude, «Sim nas três»): o
// contexto da missão (missions.context, migração 021) é apagado quando a
// missão termina, ou até 30 dias depois, ou antes, se a pessoa esvaziar o
// campo (PATCH /api/missions/:id/context com vazio grava NULL) ou apagar a
// conta (lib/account-deletion.js). Junto sai o resumo do assistente ligado à
// missão (assistant_contexts, migração 019).
//
// Dois caminhos:
// 1. Na transição (clearEndedMissionContext): logo depois de a missão virar
//    'completed' (check-in do último dia) ou 'abandoned' (sair da missão).
//    Roda DEPOIS do COMMIT e nunca derruba o pedido: se falhar, o caminho 2
//    pega.
// 2. Limpeza periódica (sweepMissionContexts), na rotina dos lembretes
//    (routes/notifications.js): zera o contexto de toda missão em estado
//    final e das ativas cujo prazo (ends_at) passou há mais de 30 dias
//    (missão que ninguém fechou), e apaga o resumo do assistente dessas
//    missões e o que já venceu.
//
// Missão ativa NUNCA perde o contexto aqui: todo comando filtra pelo estado.
// Antes das migrações 019/021 (tabela ou coluna ausente) cada passo é um
// no-op calmo. Nenhum texto da pessoa vai para o log: só o código do erro.
//
// Grande Irmão do Duo (migração 023, decisão de 07/12): as notas da dupla e
// os aceites saem nos mesmos três momentos (lib/duo-assistant.js). Antes da
// 023, no-op calmo.
// ============================================

const { clearDuoPair, clearEndedDuoNotes, sweepDuoNotes } = require('./duo-assistant');

// Estados finais que existem no código (routes/checkins.js e
// routes/missions.js). 'waiting' sai com DELETE; 'active' não é final.
const FINAL_MISSION_STATUSES = Object.freeze(['completed', 'abandoned']);
const FINAL_SQL = FINAL_MISSION_STATUSES.map((s) => `'${s}'`).join(', ');

// Missão ativa cujo prazo passou há mais de 30 dias: terminou pelo tempo.
const STALE_ACTIVE_DAYS = 30;
function staleActiveSql(alias = '') {
  const p = alias ? `${alias}.` : '';
  return `(${p}status = 'active' AND ${p}ends_at IS NOT NULL
             AND ${p}ends_at <= NOW() - INTERVAL '${STALE_ACTIVE_DAYS} days')`;
}

const MISSING_CODES = new Set(['42703', '42P01']);

function isMissingSchema(err) {
  return !!err && MISSING_CODES.has(err.code);
}

// Cada passo isolado: um erro de esquema ausente não impede o outro.
async function runStep(dbLike, sql, params) {
  try {
    const res = await dbLike.query(sql, params);
    return res && typeof res.rowCount === 'number' ? res.rowCount : 0;
  } catch (err) {
    if (!isMissingSchema(err)) {
      console.error('Limpeza do contexto da missão falhou:', err && err.code ? err.code : 'erro');
    }
    return 0;
  }
}

// Caminho 1. missionId: a missão que acabou de fechar. userId: quem fechou
// (as outras missões dela já terminadas também saem, por garantia). Só
// toca missões em estado final.
async function clearEndedMissionContext(dbLike, { missionId, userId }) {
  const params = [Number(missionId) || null, Number(userId) || null];
  const missions = await runStep(
    dbLike,
    `UPDATE missions
     SET context = NULL
     WHERE context IS NOT NULL
       AND status IN (${FINAL_SQL})
       AND (id = $1 OR user_id = $2)`,
    params
  );
  const summaries = await runStep(
    dbLike,
    `DELETE FROM assistant_contexts ac
     USING missions m
     WHERE ac.mission_id = m.id
       AND m.status IN (${FINAL_SQL})
       AND (m.id = $1 OR m.user_id = $2)`,
    params
  );
  // Notas da dupla da missão terminada saem para os dois (07/12).
  await clearEndedDuoNotes(dbLike, { missionId, userId });
  return { missions, summaries };
}

// Duo antigo (partner_id na MESMA missão): quando alguém sai, a missão
// continua com o outro, mas a descrição (contexto) e o resumo do assistente
// dela saem (decisão de 01/12, «contexto no fim da missão», item 2). Não
// olha o estado: a missão segue ativa com quem ficou.
async function clearLeftDuoMissionContext(dbLike, missionId) {
  const params = [Number(missionId) || null];
  const missions = await runStep(
    dbLike,
    'UPDATE missions SET context = NULL WHERE id = $1 AND context IS NOT NULL',
    params
  );
  const summaries = await runStep(
    dbLike,
    'DELETE FROM assistant_contexts WHERE mission_id = $1',
    params
  );
  // O par acabou: as notas da dupla e os aceites saem para os dois (07/12).
  await clearDuoPair(dbLike, missionId);
  return { missions, summaries };
}

// Caminho 2. Sem parâmetros: vale para todas as missões.
async function sweepMissionContexts(dbLike) {
  const missions = await runStep(
    dbLike,
    `UPDATE missions
     SET context = NULL
     WHERE context IS NOT NULL
       AND (status IN (${FINAL_SQL})
            OR ${staleActiveSql()})`,
    []
  );
  const summaries = await runStep(
    dbLike,
    `DELETE FROM assistant_contexts ac
     USING missions m
     WHERE ac.mission_id = m.id
       AND (m.status IN (${FINAL_SQL})
            OR ${staleActiveSql('m')})`,
    []
  );
  const expired = await runStep(
    dbLike,
    'DELETE FROM assistant_contexts WHERE expires_at <= NOW()',
    []
  );
  await sweepDuoNotes(dbLike);
  return { missions, summaries: summaries + expired };
}

module.exports = {
  FINAL_MISSION_STATUSES,
  STALE_ACTIVE_DAYS,
  clearEndedMissionContext,
  clearLeftDuoMissionContext,
  sweepMissionContexts
};
