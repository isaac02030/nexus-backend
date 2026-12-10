// ============================================
// NEXUS — Grande Irmão do Duo: aceite, notas da dupla e quando apagar
//
// Decisões do dono do projeto de 07/12 («Sim nas 3» e frases do bloco A),
// spec da Clara (visual/spec-grande-irmao-duo.md, privado do conselho) e
// proposta legal do Pirro. Migração 023 (NÃO aplicada).
//
// - Só o Duo por convite: a MESMA missão, mode 'parceiro', com partner_id e
//   pair_started_at, sem par ativo em mission_matches (o pareamento
//   automático está desligado: MATCHING_ENABLED=false; par por
//   mission_matches fica de fora, fechado). O Rival continua sem Grande Irmão.
// - Aceite próprio e separado (LGPD art. 11, I), por pessoa e por missão Duo,
//   com a hora do servidor e a versão do texto. Vale só para o par em que foi
//   dado (pair_started_at igual ao da missão): com outro parceiro, aceita de
//   novo.
// - Nota da dupla: pergunta + resposta da IA. Só aparece para o par em que
//   foi feita (mesmo pair_started_at e autor ainda no par). Crise nunca
//   entra, nem a resposta reserva.
// - Apagar: no fim da missão, tudo, para os dois; quando o par acaba (sair,
//   continuar em Solo, bloquear, apagar a conta), tudo do par, para os dois
//   (spec, seção 5); quando a pessoa retira o aceite, o aceite e as notas
//   dela. A rotina periódica apaga o que sobrar de par que já não existe.
// Antes da 023 (tabelas ausentes, 42P01) cada limpeza é um no-op calmo.
// Nenhum texto da pessoa vai para o log.
// ============================================

const DUO_ASSISTANT_CONSENT_VERSION = 'gi-duo-beta-1';
const DUO_NOTES_PAGE_SIZE = 20;
const DUO_QUESTION_MAX = 500;

const FINAL_SQL = "'completed', 'abandoned'";
const STALE_ACTIVE_DAYS = 30;

// A missão é um Duo por convite ativo agora? (alias de missions)
function activeDuoSql(alias = 'm') {
  if (!/^[a-z_]+$/.test(alias)) throw new Error('apelido inválido');
  return `(${alias}.status = 'active'
           AND ${alias}.mode = 'parceiro'
           AND ${alias}.partner_id IS NOT NULL
           AND ${alias}.pair_started_at IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM mission_matches mm
             WHERE mm.status = 'active'
               AND (mm.mission_a_id = ${alias}.id OR mm.mission_b_id = ${alias}.id)
           ))`;
}

const MISSING_CODES = new Set(['42P01', '42703']);
function isMissingSchema(err) {
  return !!err && MISSING_CODES.has(err.code);
}

async function runStep(dbLike, sql, params) {
  try {
    const res = await dbLike.query(sql, params);
    return res && typeof res.rowCount === 'number' ? res.rowCount : 0;
  } catch (err) {
    if (!isMissingSchema(err)) {
      console.error('Limpeza das notas da dupla falhou:', err && err.code ? err.code : 'erro');
    }
    return 0;
  }
}

// O par desta missão acabou (alguém saiu, continuou em Solo ou bloqueou):
// notas e aceites da missão saem para os dois. Roda DEPOIS do COMMIT.
async function clearDuoPair(dbLike, missionId) {
  const params = [Number(missionId) || null];
  const notes = await runStep(dbLike, 'DELETE FROM duo_assistant_notes WHERE mission_id = $1', params);
  const consents = await runStep(dbLike, 'DELETE FROM duo_assistant_consents WHERE mission_id = $1', params);
  return { notes, consents };
}

// Missão terminada (concluída ou abandonada): tudo dela sai, para os dois.
// Mesmo molde de clearEndedMissionContext: a missão do pedido ou outras da
// pessoa já em estado final.
async function clearEndedDuoNotes(dbLike, { missionId, userId }) {
  const params = [Number(missionId) || null, Number(userId) || null];
  const where = `m.status IN (${FINAL_SQL}) AND (m.id = $1 OR m.user_id = $2 OR m.partner_id = $2)`;
  const notes = await runStep(
    dbLike,
    `DELETE FROM duo_assistant_notes n USING missions m WHERE n.mission_id = m.id AND ${where}`,
    params
  );
  const consents = await runStep(
    dbLike,
    `DELETE FROM duo_assistant_consents c USING missions m WHERE c.mission_id = m.id AND ${where}`,
    params
  );
  return { notes, consents };
}

// Rotina periódica (a mesma dos lembretes): apaga nota e aceite de missão
// terminada, de missão ativa vencida há mais de 30 dias e de par que já não
// existe (outro modo, sem parceiro, outro início de par, autor fora do par).
function goneSql(t, who) {
  return `(m.status IN (${FINAL_SQL})
           OR (m.status = 'active' AND m.ends_at IS NOT NULL
               AND m.ends_at <= NOW() - INTERVAL '${STALE_ACTIVE_DAYS} days')
           OR m.mode IS DISTINCT FROM 'parceiro'
           OR m.partner_id IS NULL
           OR m.pair_started_at IS DISTINCT FROM ${t}.pair_started_at
           OR (${t}.${who} IS DISTINCT FROM m.user_id AND ${t}.${who} IS DISTINCT FROM m.partner_id))`;
}

async function sweepDuoNotes(dbLike) {
  const notes = await runStep(
    dbLike,
    `DELETE FROM duo_assistant_notes n USING missions m WHERE n.mission_id = m.id AND ${goneSql('n', 'author_id')}`,
    []
  );
  const consents = await runStep(
    dbLike,
    `DELETE FROM duo_assistant_consents c USING missions m WHERE c.mission_id = m.id AND ${goneSql('c', 'user_id')}`,
    []
  );
  return { notes, consents };
}

module.exports = {
  DUO_ASSISTANT_CONSENT_VERSION,
  DUO_NOTES_PAGE_SIZE,
  DUO_QUESTION_MAX,
  activeDuoSql,
  clearDuoPair,
  clearEndedDuoNotes,
  isMissingSchema,
  sweepDuoNotes
};
