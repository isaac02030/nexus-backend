// ============================================
// NEXUS — Fim do Duo na MESMA missão: o texto privado de quem saiu
//
// No Duo por convite há uma missão só, com dono (user_id) e parceiro
// (partner_id). Quando alguém sai, quem fica continua a missão. Se quem sai é
// o dono, a missão muda de mãos. O que era só de quem saiu é apagado na MESMA
// transação: ou tudo muda, ou nada muda.
//
// A missão muda de mãos (sai o dono):
//   commitment_window («quando e onde»)     só do dono: apagado
//   urge_plan («quando der vontade»)        só do dono: apagado
//   description (campo antigo)              só do dono: apagado
//   user_contact (Porta Aberta)             de quem saiu: dá lugar ao de quem fica
//   checkins.note de quem saiu              só do autor: apagada (o dia fica)
//   title, daily_minimum, why_it_matters, fallback_plan,
//   study_*, subject                        o par já via: ficam. Se quem
//                                           escreveu excluir a conta depois,
//                                           saem (lib/account-deletion.js; o
//                                           mínimo, só com prova de quem é)
//   category, direction, mission_weekdays,
//   weekday_history                         o par já via: ficam, mesmo se quem
//                                           escreveu excluir a conta depois
//                                           (são as regras da missão de quem
//                                           continua)
//   checkins.relapse («passei do limite»)   fica na linha de quem saiu, que só
//                                           o autor recebe; sai com a conta
//   users.health_consent_*                  é da pessoa, não da missão
//
// A missão fica com o dono (sai o parceiro, ou bloqueio): o que é do dono
// fica. Sai só o contato do parceiro.
//
// Nos dois casos, porque o par acabou: a descrição (missions.context: os dois
// podiam escrever nela, e o texto guardado não diz de quem é; 01/12), a memória do
// assistente nesta missão, as notas da dupla e os aceites (07/12).
//
// Coluna nova na missão: decidir aqui o que acontece com ela.
// test/duo-exit.test.js falha enquanto ela não for classificada.
//
// Contatos da Porta Aberta quando o par acaba (sair, seguir solo, bloquear,
// excluir a conta). Duo: sai o do par; o do dono fica na missão dele. Rival:
// saem os dois. Se a missão só foi concluída, o par continua e nada sai aqui.
//
// Excluir a conta tem os seus passos em lib/account-deletion.js. No par por
// mission_matches cada pessoa tem a sua missão: nada muda de mãos.
// ============================================

const { db } = require('./db');

const MISSING_CODES = new Set(['42703', '42P01']);

// Coluna ou tabela de migração que pode faltar: SAVEPOINT, para a falta dela
// não derrubar a saída. Qualquer outro erro sobe e desfaz tudo.
async function ifPresent(client, sql, params) {
  await client.query('SAVEPOINT texto_do_par');
  try {
    await client.query(sql, params);
    await client.query('RELEASE SAVEPOINT texto_do_par');
  } catch (err) {
    if (!err || !MISSING_CODES.has(err.code)) throw err;
    await client.query('ROLLBACK TO SAVEPOINT texto_do_par');
  }
}

// Dentro da transação que encerra o par, com a missão travada.
async function clearPairTexts(client, missionId) {
  const params = [Number(missionId)];
  await ifPresent(client, 'UPDATE missions SET context = NULL WHERE id = $1 AND context IS NOT NULL', params);
  await ifPresent(client, 'DELETE FROM assistant_contexts WHERE mission_id = $1', params);
  await ifPresent(client, 'DELETE FROM duo_assistant_notes WHERE mission_id = $1::int', params);
  await ifPresent(client, 'DELETE FROM duo_assistant_consents WHERE mission_id = $1::int', params);
}

// Encerra o Duo desta missão a pedido de userId. stay: false = userId sai;
// true = userId continua e a outra pessoa sai. Devolve false se a pessoa já
// não está num Duo ativo aqui (nada muda).
async function endSameMissionDuo(missionId, userId, { stay = false } = {}) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT * FROM missions
       WHERE id = $1 AND status = 'active' AND (user_id = $2 OR partner_id = $2)
       FOR UPDATE`,
      [missionId, userId]
    );
    const mission = found.rows[0];
    if (!mission || !mission.partner_id || mission.mode === 'solo') {
      await client.query('ROLLBACK');
      return false;
    }
    const isOwner = Number(mission.user_id) === Number(userId);
    if (isOwner !== stay) {
      // Sai o dono: a missão passa ao parceiro, sem o que era só do dono.
      const leaverId = mission.user_id;
      await client.query(
        `UPDATE missions
         SET user_id = partner_id, partner_id = NULL, mode = 'solo',
             commitment_window = NULL, description = NULL,
             user_contact = CASE WHEN mode = 'rival' THEN NULL ELSE partner_contact END, partner_contact = NULL
         WHERE id = $1`,
        [mission.id]
      );
      await ifPresent(client, 'UPDATE missions SET urge_plan = NULL WHERE id = $1 AND urge_plan IS NOT NULL', [mission.id]);
      await client.query(
        'UPDATE checkins SET note = NULL WHERE mission_id = $1 AND user_id = $2 AND note IS NOT NULL',
        [mission.id, leaverId]
      );
    } else {
      await client.query(
        `UPDATE missions SET partner_id = NULL, mode = 'solo',
             user_contact = CASE WHEN mode = 'rival' THEN NULL ELSE user_contact END, partner_contact = NULL
         WHERE id = $1`,
        [mission.id]
      );
    }
    await clearPairTexts(client, mission.id);
    await client.query('COMMIT');
    return true;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { clearPairTexts, endSameMissionDuo };
