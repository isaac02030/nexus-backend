// ============================================
// NEXUS — Limpeza dos dados antigos ⚠️ dados pessoais, SEM VOLTA
//
// Roda de hora em hora, na rotina de routes/notifications.js, e SÓ com
// OLD_DATA_CLEANUP=on (exatamente assim, lido a cada rodada). Sem a variável
// ou com outro valor, nem consulta o banco.
//
// 1. 12 meses depois do fim da missão, esvazia (a linha fica):
//      checkins.note                        nota do check-in
//      checkins.relapse                     «passei do limite» (volta a FALSE)
//      missions.urge_plan                   plano de vontade
//      missions.commitment_window           «quando e onde»
//      missions.user_contact e partner_contact   contato da Porta Aberta
// 2. Com mais de 90 dias, apaga linhas de notification_log, menos KEPT_NOTICES.
// 3. Com mais de 12 meses, apaga linhas de
//      moderation_decisions   o motivo do que a equipe decidiu. Suspensão: os 12
//                             meses contam de quando foi desfeita; em vigor, fica
//      report_outcomes        o resultado que quem denunciou vê
// 4. Apaga linhas de acceptance_proofs com o prazo vencido (5 anos, apagar_em).
//
// NUNCA apaga missão, contrato, check-in, mensagem, moeda nem título: na
// parte 1 só há UPDATE de um campo; DELETE, só nas tabelas das partes 2 a 4.
//
// FIM DA MISSÃO: a data final, mesmo que ninguém a tenha concluído nem
// encerrado (o status não é mudado aqui). É a maior entre
//   missions.ends_at   ao sair, a hora da saída; nos outros casos, a data
//                      prevista (concluir não grava hora);
//   o último check-in da missão, de qualquer participante (no Duo, a missão
//                      pode ser concluída depois da data prevista).
// Missão em espera ou em outro status, ends_at vazia ou no futuro, ou check-in
// sem data: não apaga.
//
// Duo: é uma missão só, então o fim é o mesmo para os dois. Rival e outros
// pares por mission_matches: cada pessoa tem a sua missão, e o que é dela
// segue a missão DELA. Menos os dois contatos da Porta Aberta, que só valem
// juntos: esperam as duas missões terminarem, a última manda.
//
// Cada passo é isolado e em lotes (menos o das provas). Um lote é um comando só, que pula linha
// travada (SKIP LOCKED): nunca espera por ninguém; o que sobrar fica para a
// hora seguinte. No log, só contagens e código de erro.
// ============================================

const { FINAL_MISSION_STATUSES } = require('./mission-context-cleanup');

const MISSION_DATA_MONTHS = 12;
const NOTICE_LOG_DAYS = 90;
const BATCH_SIZE = 500;
const MAX_BATCHES = 20;

// Avisos lidos muito depois do envio. Os outros só servem para não repetir no
// mesmo dia e para o teto do dia (sent_on = hoje).
//   volta              sai uma vez na vida: a linha é a trava (notifications.js)
//   direction_switch   prova de quem é o mínimo do contrato quando alguém
//                      exclui a conta (lib/account-deletion.js)
// Consulta nova que leia avisos antigos: rever esta lista (o teste
// «quem lê o registro de avisos» falha para lembrar).
const KEPT_NOTICES = Object.freeze(['volta', 'direction_switch']);

const quoted = (list) => list.map((s) => `'${s}'`).join(', ');
const LIMIT_DATE = `(NOW() - INTERVAL '${MISSION_DATA_MONTHS} months')`;

// 'active' entra porque a data vencida também é fim.
const DATED_STATUSES = [...FINAL_MISSION_STATUSES, 'active'];

// m: apelido da missão, sempre um nome fixo deste arquivo.
const endedLongAgoSql = (m) => `(${m}.status IN (${quoted(DATED_STATUSES)})
         AND ${m}.ends_at <= ${LIMIT_DATE}
         AND NOT EXISTS (
           SELECT 1 FROM checkins late
           WHERE late.mission_id = ${m}.id AND (late.created_at <= ${LIMIT_DATE}) IS NOT TRUE
         ))`;

// partner_id vazio: o par já acabou e a missão não diz mais com quem foi;
// espera a de todos os pares que ela teve.
const partnerEndedLongAgoSql = `NOT EXISTS (
           SELECT 1 FROM mission_matches mm
           JOIN missions o ON o.id IN (mm.mission_a_id, mm.mission_b_id) AND o.id <> m.id
           WHERE m.id IN (mm.mission_a_id, mm.mission_b_id)
             AND (m.partner_id IS NULL OR o.user_id = m.partner_id)
             AND ${endedLongAgoSql('o')} IS NOT TRUE
         )`;

// MATERIALIZED: o lote é escolhido uma vez só, senão o LIMIT não valeria.
const checkinStep = (name, set, filled) => ({
  name,
  sql: `WITH lote AS MATERIALIZED (
       SELECT c.id FROM checkins c JOIN missions m ON m.id = c.mission_id
       WHERE ${filled} AND ${endedLongAgoSql('m')}
       LIMIT $1 FOR NO KEY UPDATE OF c SKIP LOCKED
     )
     UPDATE checkins SET ${set} FROM lote WHERE checkins.id = lote.id`
});

// O UPDATE vem escrito por inteiro, nunca com a coluna variável: test/
// account-deletion.test.js confere que ninguém muda o contrato por aqui.
const missionStep = (name, filled, update, extra = '') => ({
  name,
  sql: `WITH lote AS MATERIALIZED (
       SELECT m.id FROM missions m
       WHERE ${filled} AND ${endedLongAgoSql('m')}${extra}
       LIMIT $1 FOR NO KEY UPDATE OF m SKIP LOCKED
     )
     ${update} FROM lote WHERE missions.id = lote.id`
});

const OLD_DATA_STEPS = Object.freeze([
  checkinStep('notas', 'note = NULL', 'c.note IS NOT NULL'),
  checkinStep('passei_do_limite', 'relapse = FALSE', 'c.relapse = TRUE'),
  missionStep('plano_de_vontade', 'm.urge_plan IS NOT NULL', 'UPDATE missions SET urge_plan = NULL'),
  missionStep('quando_e_onde', 'm.commitment_window IS NOT NULL', 'UPDATE missions SET commitment_window = NULL'),
  missionStep('contato_do_dono', 'm.user_contact IS NOT NULL', 'UPDATE missions SET user_contact = NULL',
    ` AND ${partnerEndedLongAgoSql}`),
  missionStep('contato_do_par', 'm.partner_contact IS NOT NULL', 'UPDATE missions SET partner_contact = NULL',
    ` AND ${partnerEndedLongAgoSql}`),
  {
    name: 'avisos',
    sql: `WITH lote AS MATERIALIZED (
       SELECT n.id FROM notification_log n
       WHERE n.sent_on < CURRENT_DATE - ${NOTICE_LOG_DAYS} AND n.kind NOT IN (${quoted(KEPT_NOTICES)})
       LIMIT $1 FOR UPDATE OF n SKIP LOCKED
     )
     DELETE FROM notification_log USING lote WHERE notification_log.id = lote.id`
  },
  {
    name: 'decisoes',
    sql: `WITH lote AS MATERIALIZED (
       SELECT d.id FROM moderation_decisions d
       WHERE (CASE WHEN d.measure = 'suspended' THEN d.reverted_at ELSE d.decided_at END) <= ${LIMIT_DATE}
       LIMIT $1 FOR UPDATE OF d SKIP LOCKED
     )
     DELETE FROM moderation_decisions USING lote WHERE moderation_decisions.id = lote.id`
  },
  {
    name: 'resultados_de_denuncias',
    sql: `WITH lote AS MATERIALIZED (
       SELECT r.id FROM report_outcomes r
       WHERE r.decided_at <= ${LIMIT_DATE}
       LIMIT $1 FOR UPDATE OF r SKIP LOCKED
     )
     DELETE FROM report_outcomes USING lote WHERE report_outcomes.id = lote.id`
  },
  {
    // Sem lote: o app não pode travar nem ler estas linhas, só o prazo delas. São
    // poucas (uma por conta excluída) e o banco recusa apagar uma no prazo.
    name: 'provas_vencidas',
    whole: true,
    sql: 'DELETE FROM acceptance_proofs WHERE apagar_em <= NOW()'
  }
]);

// Coluna ou tabela de uma migração que falta: nada a limpar ali, sem log.
const MISSING_CODES = new Set(['42703', '42P01']);

// Só o valor exato «on» liga: apagar é sem volta, então engano deixa desligada.
const cleanupEnabled = () => process.env.OLD_DATA_CLEANUP === 'on';
const cleanupStatus = () => `Limpeza dos dados antigos: ${cleanupEnabled() ? 'ligada' : 'desligada (OLD_DATA_CLEANUP não é «on»)'}.`;

// Nunca lança. Devolve quantas linhas cada passo mudou ({} se desligada).
async function sweepOldData(dbLike, { batchSize = BATCH_SIZE, maxBatches = MAX_BATCHES } = {}) {
  const counts = {};
  if (!cleanupEnabled()) return counts;
  for (const step of OLD_DATA_STEPS) {
    counts[step.name] = 0;
    try {
      for (let i = 0; i < maxBatches; i += 1) {
        const res = await dbLike.query(step.sql, step.whole ? [] : [batchSize]);
        const changed = res && typeof res.rowCount === 'number' ? res.rowCount : 0;
        counts[step.name] += changed;
        if (step.whole || changed < batchSize) break;
      }
    } catch (err) {
      if (!err || !MISSING_CODES.has(err.code)) {
        console.error(`Limpeza dos dados antigos falhou (${step.name}):`, err && err.code ? err.code : 'erro');
      }
    }
  }
  if (Object.values(counts).some((n) => n > 0)) {
    console.log('Limpeza dos dados antigos:', JSON.stringify(counts));
  }
  return counts;
}

module.exports = { KEPT_NOTICES, OLD_DATA_STEPS, cleanupStatus, sweepOldData };
