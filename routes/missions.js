// ============================================
// NEXUS - Rotas de Missoes
// Criar, ver e fazer match
// ============================================

const express = require('express');
const { RIVAL_NO_STOP_MESSAGE, RIVAL_NO_STOP_CODE, isStopMission } = require('../lib/stop-mission');
const { db } = require('../lib/db');
const { avatarSql, cleanAvatar } = require('../lib/avatars');
const auth = require('../middleware/auth');
const { validateMissionWeekdays, missionDayContextFor, MISSION_WEEKDAYS_FORMAT_MESSAGE } = require('../lib/mission-days');
const { planWeekdayChange } = require('../lib/weekday-change');
const { reminderClock } = require('../lib/mission-today');
const { deviceTimezoneFromRequest } = require('../lib/reminder-schedule');
const { parseArea, parseSubject, SUBJECT_TOO_LONG_MESSAGE } = require('../lib/community-access');
const { tooLongToFilter } = require('../lib/note-limit');
const { classifyNote } = require('../lib/crisis-filter');
const { denySuspended, suspendedSql } = require('../lib/suspension');
const { publicMission, hideCommitmentWindow } = require('../lib/mission-public');
const { pausarAvisosPorCrise } = require('../lib/reminder-pause');
const { healthConsentState, URGE_PLAN_CONSENT_MESSAGE } = require('../lib/health-consent');

// Dia do calendário para a tela. Não substitui started_at.
// Sem início: day e local_date ficam null (a missão ainda não tem dia).
function withMissionDay(row, clock, deviceTimezone, now, viewerId) {
  const pub = missionForViewer(publicMission(row), viewerId);
  if (!row || row.started_at == null || row.started_at === '') {
    return { ...pub, day: null, local_date: null };
  }
  const ctx = missionDayContextFor(row, clock.reminder_time, clock.timezone, now, deviceTimezone);
  return {
    ...pub,
    day: Number.isInteger(ctx.dayNumber) ? ctx.dayNumber : null,
    local_date: ctx.localDate || null
  };
}
const { canOpenMission, missionLimitBody } = require('../lib/mission-limit');
const { reserveContextSave, releaseContextSave, markContextSaved } = require('../lib/context-gate');
const { endSameMissionDuo } = require('../lib/duo-exit');
const { clearEndedMissionContext, FINAL_MISSION_STATUSES } = require('../lib/mission-context-cleanup');
const { turnOnMessageNoticeForPair } = require('../lib/message-notice-default');
// O que cada pessoa do par recebe da missão (lista do permitido).
const { missionForViewer } = require('../lib/mission-public');
const { isOtherSideMission } = require('../lib/mission-participation');

// Todo texto livre do contrato e da missão fica no banco e passa pelo filtro
// de crise antes de tudo (decisão de 27/11; antes, só o assunto do PR 45).
// Com alerta em qualquer campo, a missão não é criada, nada é gravado e o
// texto não vai para log; vale o nível mais alto entre os campos.
const MISSION_CRISIS_MESSAGE = 'A missão não foi criada. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';
const MISSION_TEXT_FIELDS = Object.freeze([
  'title', 'category', 'description', 'daily_minimum', 'commitment_window', 'why_it_matters',
  'fallback_plan', 'study_focus', 'study_current_stage', 'study_target_outcome', 'subject', 'context',
  'urge_plan'
]);

// Contexto da missão (migração 021, decisão de 01/12): até 280 caracteres,
// opcional, editável. Textos para o sim do dono do projeto.
const CONTEXT_MAX = 280;
const CONTEXT_TOO_LONG_MESSAGE = `A descrição passou do limite de ${CONTEXT_MAX} letras. Encurte um pouco e guarde de novo.`;
const CONTEXT_NOT_TEXT_MESSAGE = 'A descrição precisa ser um texto. Escreva de novo e guarde.';
const CONTEXT_UNAVAILABLE_MESSAGE = 'Ainda não dá para guardar a descrição. Tente de novo mais tarde.';
// O que a pessoa lê diz «descrição» (decisão de 01/12, tabela da Clara);
// o código, a rota e o campo continuam «context».
const CONTEXT_SAVED_MESSAGE = 'Descrição guardada.';
const CONTEXT_CLEARED_MESSAGE = 'Descrição apagada.';
const CONTEXT_LIMIT_MESSAGE = 'Você já mudou a descrição 5 vezes hoje. Amanhã dá para mudar de novo.';
const CONTEXT_ENDED_MESSAGE = 'Esta missão já terminou, então a descrição não é guardada. Para o Grande Irmão te acompanhar, comece uma missão nova.';
const FINAL_STATUS_SQL = FINAL_MISSION_STATUSES.map((s) => `'${s}'`).join(', ');
const CONTEXT_CRISIS_MESSAGE = 'A descrição não foi guardada. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';

// «Quando e onde» do contrato (Parte 5, 13/12): texto livre opcional, até 120
// letras (VARCHAR(120)), nunca GPS. O «onde» é dado pessoal do dono.
const COMMITMENT_WINDOW_MAX = 120;
const COMMITMENT_WINDOW_TOO_LONG_MESSAGE = `O «quando e onde» passou do limite de ${COMMITMENT_WINDOW_MAX} letras. Encurte um pouco e guarde de novo.`;
const COMMITMENT_WINDOW_NOT_TEXT_MESSAGE = 'O «quando e onde» precisa ser um texto. Escreva de novo e guarde.';
const COMMITMENT_WINDOW_SAVED_MESSAGE = 'Quando e onde guardado.';
const COMMITMENT_WINDOW_CLEARED_MESSAGE = 'Quando e onde apagado.';
const COMMITMENT_WINDOW_CRISIS_MESSAGE = 'O «quando e onde» não foi guardado. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';

function parseCommitmentWindow(raw) {
  if (raw == null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: COMMITMENT_WINDOW_NOT_TEXT_MESSAGE, code: 'invalid_commitment_window' };
  const limpo = raw.trim();
  if (!limpo) return { ok: true, value: null };
  if ([...limpo].length > COMMITMENT_WINDOW_MAX) return { ok: false, error: COMMITMENT_WINDOW_TOO_LONG_MESSAGE, code: 'commitment_window_too_long' };
  return { ok: true, value: limpo };
}

// Missão de parar (Parte 5, 18/12; migração 026). Direção: 'mais' (começar
// ou fazer mais) ou 'menos' (parar ou diminuir); sem o campo, a missão nasce
// como antes (NULL). O limite da missão de parar é o daily_minimum (pode ser
// «0»). O «quando der vontade, eu faço…» (urge_plan) é opcional, até 200
// letras, só na missão de parar, e o parceiro não o vê. Frases: PROPOSTAS
// para o sim do dono do projeto.
const DIRECTIONS = Object.freeze(['mais', 'menos']);
const URGE_PLAN_MAX = 200;
const DIRECTION_INVALID_MESSAGE = 'Escolha se a missão é para começar ou para parar.';
const URGE_PLAN_TOO_LONG_MESSAGE = `O «quando der vontade» passou do limite de ${URGE_PLAN_MAX} letras. Encurte um pouco e envie de novo.`;
const URGE_PLAN_NOT_TEXT_MESSAGE = 'O «quando der vontade» precisa ser um texto. Escreva de novo e envie.';
const URGE_PLAN_NEEDS_STOP_MESSAGE = 'O «quando der vontade» é só da missão de parar.';
const DIRECTION_UNAVAILABLE_MESSAGE = 'A missão de parar ainda não está disponível. Tente de novo mais tarde.';
const SWITCH_CRISIS_MESSAGE = 'A missão não foi trocada. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';
const SWITCH_ONLY_STOP_MESSAGE = 'A troca é só para virar missão de parar.';
const SWITCH_NOT_FOUND_MESSAGE = 'Missão não encontrada.';
const SWITCH_NOT_ACTIVE_MESSAGE = 'Só dá para trocar uma missão que está em andamento.';
const SWITCH_RIVAL_MESSAGE = 'No Rival a missão não muda de tipo.';
const SWITCH_ALREADY_MESSAGE = 'Esta missão já foi trocada uma vez.';
const SWITCH_ALREADY_STOP_MESSAGE = 'Esta missão já é de parar.';
const SWITCH_DONE_MESSAGE = 'Pronto. Agora é uma missão de parar, e seus dias continuam.';
const SWITCH_ERROR_MESSAGE = 'Não deu para trocar a missão agora. Tente de novo daqui a pouco.';
// Aviso ao parceiro do Duo: sem título nem detalhe (a tela bloqueada não
// mostra do que é a missão). Mecanismo de sempre: notification_log + push.
// Textos finais da Lanterna (22/12): sem nome da missão nem pressa.
const SWITCH_NOTICE_TITLE = 'A missão do seu Duo mudou.';
const SWITCH_NOTICE_BODY = 'Veja quando puder.';
const SWITCH_NOTICE_URL = '/nexus-v2/missao.html';
const SWITCH_NOTICE_KIND = 'direction_switch';

// Troca dos dias da semana (migração 032, 27/12). Frases: PROPOSTAS para o
// sim do dono do projeto. O motivo não é pedido nem guardado.
const WEEKDAYS_CHANGE_ERRORS = Object.freeze({
  not_found: [404, 'Missão não encontrada.'],
  mission_not_active: [409, 'Só dá para trocar os dias de uma missão em andamento.'],
  mission_not_started: [409, 'Só dá para trocar os dias de uma missão em andamento.'],
  rival_no_change: [409, 'No Rival, os dias da missão não mudam.'],
  weekdays_unavailable: [503, 'Ainda não dá para trocar os dias. Tente de novo mais tarde.'],
  already_changed: [409, 'Os dias desta missão já foram trocados uma vez.'],
  no_free_days: [409, 'Esta missão é todos os dias, então não há dia livre para trocar.'],
  different_count: [400, (count) => `Escolha ${count} dias por semana, como antes.`],
  same_days: [400, 'Estes já são os dias da sua missão. Escolha outros.'],
  no_days_left: [409, 'A missão acaba antes de os dias novos começarem. Siga com os dias de agora.'],
  busy: [503, 'Não deu para trocar os dias agora. Tente de novo daqui a pouco.'],
  error: [500, 'Não deu para trocar os dias agora. Tente de novo daqui a pouco.']
});
const WEEKDAYS_NOTICE = Object.freeze({
  kind: 'weekdays_change',
  title: 'Os dias da missão do seu Duo mudaram.',
  body: 'Veja quando puder.'
});
function weekdaysChangedMessage(startsOn, shared) {
  const [, month, day] = startsOn.split('-').map(Number);
  return `Pronto. Os dias novos valem${shared ? ' para vocês dois' : ''} a partir de segunda-feira, ${day}/${month}.`;
}

function parseDirection(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string' || !DIRECTIONS.includes(raw)) {
    return { ok: false, error: DIRECTION_INVALID_MESSAGE, code: 'invalid_direction' };
  }
  return { ok: true, value: raw };
}

function parseUrgePlan(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: URGE_PLAN_NOT_TEXT_MESSAGE, code: 'invalid_urge_plan' };
  const limpo = raw.replace(/\s+/g, ' ').trim();
  if (!limpo) return { ok: true, value: null };
  if ([...limpo].length > URGE_PLAN_MAX) return { ok: false, error: URGE_PLAN_TOO_LONG_MESSAGE, code: 'urge_plan_too_long' };
  return { ok: true, value: limpo };
}

// Limite da missão de parar: «0» vale. Número vira texto (0 não pode sumir
// no «|| null» do INSERT).
function stopLimitText(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return raw;
}

// Vazio vira null (apaga o contexto). Não texto ou longo demais: erro.
function parseContext(value) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: CONTEXT_NOT_TEXT_MESSAGE, code: 'invalid_context' };
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return { ok: true, value: null };
  if (Array.from(text).length > CONTEXT_MAX) return { ok: false, error: CONTEXT_TOO_LONG_MESSAGE, code: 'context_too_long' };
  return { ok: true, value: text };
}

// Nível e modo de prova: listas fechadas (os valores do site novo e do app
// antigo; o servidor já entende estes, em missionLevelRank e na prova do
// check-in). Fora da lista: 400. Sem o campo: o padrão de sempre.
const MISSION_LEVELS = Object.freeze(['iniciante', 'intermedio', 'intermediario', 'avancado']);
const PROOF_MODES = Object.freeze(['self_report', 'text_note', 'workout_proof', 'study_note', 'artifact_note']);
const LEVEL_INVALID_MESSAGE = 'Escolha um nível da lista.';
const PROOF_INVALID_MESSAGE = 'Escolha um modo de prova da lista.';

// Teto de proteção (2.000, lib/note-limit.js) antes do filtro de crise.
// Assunto e contexto usam a frase de «longo demais» que já existe. Os outros
// campos do contrato não tinham limite nem frase: esta foi aprovada pelo
// dono do projeto em 02/12.
const MISSION_TEXT_TOO_LONG_MESSAGE = 'Um dos textos da missão ficou longo demais. Encurte um pouco e envie de novo.';
function missionTooLong(body) {
  if (!body || typeof body !== 'object') return null;
  for (const field of MISSION_TEXT_FIELDS) {
    if (!tooLongToFilter(body[field])) continue;
    if (field === 'subject') return { error: SUBJECT_TOO_LONG_MESSAGE, code: 'invalid_subject' };
    if (field === 'context') return { error: CONTEXT_TOO_LONG_MESSAGE, code: 'context_too_long' };
    return { error: MISSION_TEXT_TOO_LONG_MESSAGE, code: 'text_too_long' };
  }
  return null;
}

function missionCrisisLevel(body) {
  if (!body || typeof body !== 'object') return null;
  let level = null;
  for (const field of MISSION_TEXT_FIELDS) {
    if (typeof body[field] !== 'string') continue;
    const found = classifyNote(body[field]);
    if (found === 'alto') return 'alto';
    if (found) level = found;
  }
  return level;
}
const router = express.Router();

let missionParticipantHealingReady = false;

// Auto-matching stays off unless the environment explicitly sets MATCHING_ENABLED=true.
function isMatchingEnabled() {
  return String(process.env.MATCHING_ENABLED || '').toLowerCase() === 'true';
}

function missionParticipantWhere(alias = 'm', userParam = '$1') {
  return `(
    ${alias}.user_id = ${userParam}
    OR ${alias}.partner_id = ${userParam}
  )`;
}

async function healPairedMissionParticipants() {
  if (missionParticipantHealingReady) return;

  await db.query(`
    WITH participant_history AS (
      SELECT mission_id, user_id
      FROM checkins
      GROUP BY mission_id, user_id

      UNION

      SELECT mission_id, sender_id AS user_id
      FROM messages
      GROUP BY mission_id, sender_id
    ),
    recoverable AS (
      SELECT
        m.id AS mission_id,
        MIN(ph.user_id) AS recovered_user_id,
        COUNT(DISTINCT ph.user_id) AS recovered_count
      FROM missions m
      JOIN participant_history ph
        ON ph.mission_id = m.id
      WHERE m.partner_id IS NULL
        AND m.mode IN ('parceiro', 'rival')
        AND ph.user_id <> m.user_id
      GROUP BY m.id
    )
    UPDATE missions m
    SET partner_id = r.recovered_user_id,
        -- Parceiro que entra sempre tem início de par (a conversa só mostra
        -- o que veio depois dele; sem início, a conversa fica vazia).
        pair_started_at = COALESCE(m.pair_started_at, NOW())
    FROM recoverable r
    WHERE m.id = r.mission_id
      AND r.recovered_count = 1
  `);

  missionParticipantHealingReady = true;
}

async function healWaitingSoloMissions() {
  await db.query(`
    UPDATE missions
    SET status = 'active',
        started_at = COALESCE(started_at, created_at, NOW()),
        ends_at = COALESCE(ends_at, COALESCE(started_at, created_at, NOW()) + COALESCE(duration_days, 30) * INTERVAL '1 day')
    WHERE mode = 'solo'
      AND status = 'waiting'
  `);

  await db.query(`
    UPDATE missions
    SET match_preference = COALESCE(match_preference, mode),
        mode = 'solo',
        status = 'active',
        started_at = COALESCE(started_at, created_at, NOW()),
        ends_at = COALESCE(ends_at, COALESCE(started_at, created_at, NOW()) + COALESCE(duration_days, 30) * INTERVAL '1 day')
    WHERE status = 'waiting'
      AND mode IN ('parceiro', 'rival')
      AND partner_id IS NULL
  `);
}

// Encerra o par por mission_matches dentro de uma transação JÁ ABERTA pelo
// chamador (o bloqueio do chat usa esta parte para gravar o bloqueio e o fim
// do par juntos). Devolve false se não há par ativo.
async function endMatchInTransaction(client, missionId, userId, { abandon = false } = {}) {
  const pairRes = await client.query(
    `SELECT mm.*, ma.user_id AS user_a, mb.user_id AS user_b,
            ma.id AS mission_a, mb.id AS mission_b
     FROM mission_matches mm
     JOIN missions ma ON ma.id = mm.mission_a_id
     JOIN missions mb ON mb.id = mm.mission_b_id
     WHERE mm.status = 'active'
       AND (mm.mission_a_id = $1 OR mm.mission_b_id = $1)
       AND (ma.user_id = $2 OR mb.user_id = $2)
     LIMIT 1
     FOR UPDATE OF mm`,
    [missionId, userId]
  );
  const pair = pairRes.rows[0];
  if (!pair) return false;

  const isMissionAOwner = Number(pair.user_a) === Number(userId);
  const ownedMissionId = isMissionAOwner ? pair.mission_a : pair.mission_b;
  const counterpartMissionId = isMissionAOwner ? pair.mission_b : pair.mission_a;
  await client.query(
    `UPDATE missions
     SET mode = 'solo', partner_id = NULL, match_preference = NULL, pair_started_at = NULL,
         status = CASE WHEN id = $1 AND $3 THEN 'abandoned' ELSE status END,
         ends_at = CASE WHEN id = $1 AND $3 THEN NOW() ELSE ends_at END,
         user_contact = CASE WHEN mode = 'rival' THEN NULL ELSE user_contact END, partner_contact = NULL
     WHERE id IN ($1, $2)`,
    [ownedMissionId, counterpartMissionId, abandon]
  );
  await client.query(
    `UPDATE mission_matches SET status = 'ended', ended_at = NOW() WHERE id = $1`,
    [pair.id]
  );
  return true;
}

async function endLinkedMissionMatch(missionId, userId, { abandon = false } = {}) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const ended = await endMatchInTransaction(client, missionId, userId, { abandon });
    await client.query('COMMIT');
    return ended;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

router.post('/', auth, async (req, res) => {
  const {
    title,
    category,
    level,
    mode,
    description,
    daily_minimum,
    commitment_window,
    why_it_matters,
    fallback_plan,
    proof_mode,
    study_focus,
    study_current_stage,
    study_target_outcome,
    mission_weekdays,
    area,
    subject,
    context,
    duration_days,
    direction,
    urge_plan
  } = req.body;
  const userId = req.user.userId;

  // Texto enorme: 400 antes de qualquer filtro (nada gravado).
  const tooLong = missionTooLong(req.body);
  if (tooLong) return res.status(400).json(tooLong);
  const crisisLevel = missionCrisisLevel(req.body);
  if (crisisLevel) await pausarAvisosPorCrise(db, req.user.userId);
  if (crisisLevel) {
    return res.status(200).json({
      saved: false,
      crisis: true,
      crisis_level: crisisLevel,
      message: MISSION_CRISIS_MESSAGE
    });
  }

  if (!title || !category) {
    return res.status(400).json({ error: 'Titulo e categoria sao obrigatorios.' });
  }

  // «Quando e onde» (Parte 5): opcional, aparado, no máximo 120 letras.
  const janela = parseCommitmentWindow(commitment_window);
  if (!janela.ok) return res.status(400).json({ error: janela.error, code: janela.code });

  // Duracao da missao (decisao de 05/12): 7, 14 ou 30 dias. Sem o campo, 30,
  // como antes. Merito e criacao de comunidade continuam pedindo 30
  // (MERIT_MIN_DAYS em lib/merit.js e CREATE_MIN_DAYS em routes/communities.js).
  const durationDays = duration_days === undefined || duration_days === null || duration_days === ''
    ? 30
    : (typeof duration_days === 'number' || typeof duration_days === 'string' ? Number(duration_days) : NaN);
  if (![7, 14, 30].includes(durationDays)) {
    return res.status(400).json({ error: 'A missao dura 7, 14 ou 30 dias.', code: 'invalid_duration' });
  }

  // Dias da missão (1 = segunda ... 7 = domingo), de 3 a 7 por semana.
  // Sem o campo, valem todos os dias, como antes.
  const weekdays = validateMissionWeekdays(mission_weekdays);
  if (!weekdays.ok) {
    return res.status(400).json({ error: weekdays.error });
  }
  if (level != null && !MISSION_LEVELS.includes(level)) {
    return res.status(400).json({ error: LEVEL_INVALID_MESSAGE, code: 'invalid_level' });
  }
  if (proof_mode != null && !PROOF_MODES.includes(proof_mode)) {
    return res.status(400).json({ error: PROOF_INVALID_MESSAGE, code: 'invalid_proof_mode' });
  }

  // Área (mente, corpo ou rotina) e assunto (migração 013). Opcionais por
  // enquanto: sem eles, a missão é criada como antes (sem área, lê a
  // comunidade mas não posta). Com eles, só valores válidos.
  const areaChoice = parseArea(area);
  if (!areaChoice.ok) {
    return res.status(400).json({ error: areaChoice.error, code: 'invalid_area' });
  }
  const subjectChoice = parseSubject(subject);
  if (!subjectChoice.ok) {
    return res.status(400).json({ error: subjectChoice.error, code: 'invalid_subject' });
  }
  const contextChoice = parseContext(context);
  if (!contextChoice.ok) {
    return res.status(400).json({ error: contextChoice.error, code: contextChoice.code });
  }
  // Direção e «quando der vontade» (Parte 5, migração 026).
  const directionChoice = parseDirection(direction);
  if (!directionChoice.ok) {
    return res.status(400).json({ error: directionChoice.error, code: directionChoice.code });
  }
  const urgeChoice = parseUrgePlan(urge_plan);
  if (!urgeChoice.ok) {
    return res.status(400).json({ error: urgeChoice.error, code: urgeChoice.code });
  }
  if (urgeChoice.value !== null && directionChoice.value !== 'menos') {
    return res.status(400).json({ error: URGE_PLAN_NEEDS_STOP_MESSAGE, code: 'urge_plan_needs_stop' });
  }
  const dailyMinimum = directionChoice.value === 'menos' ? stopLimitText(daily_minimum) : daily_minimum;
  // Missão de parar não entra no Rival (decisão de 17/12), nem esperando par.
  if (directionChoice.value === 'menos' && mode === 'rival') {
    return res.status(409).json({ error: RIVAL_NO_STOP_MESSAGE, code: RIVAL_NO_STOP_CODE });
  }

  let client;
  let committed = false;
  try {
    await healPairedMissionParticipants();
    await healWaitingSoloMissions();

    // No máximo 3 missões ativas (decisão de 01/12, lib/mission-limit.js).
    // A linha da pessoa fica travada até o fim: dois pedidos ao mesmo tempo
    // não passam do limite.
    client = await db.connect();
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    // «Quando der vontade» (dado de saúde, Parte 5): só com o sim da tela
    // 5-C, lido com a linha da pessoa travada. Sem a 026: 503 calmo.
    if (urgeChoice.value !== null) {
      const consent = await healthConsentState(client, userId);
      if (!consent.available) {
        await client.query('ROLLBACK');
        committed = true;
        return res.status(503).json({ error: DIRECTION_UNAVAILABLE_MESSAGE, code: 'direction_unavailable' });
      }
      if (!consent.granted) {
        await client.query('ROLLBACK');
        committed = true;
        return res.status(403).json({ error: URGE_PLAN_CONSENT_MESSAGE, code: 'health_consent_required' });
      }
    }
    if (!(await canOpenMission(userId, client))) {
      await client.query('ROLLBACK');
      committed = true;
      return res.status(409).json(missionLimitBody());
    }

    const requestedMode = ['parceiro', 'rival'].includes(mode) ? mode : 'solo';
    // A coluna mission_weekdays vem da migração 004. Só entra no INSERT
    // quando a pessoa escolheu os dias; sem escolha, o INSERT fica igual
    // ao de antes e funciona mesmo sem a migração aplicada.
    const withWeekdays = weekdays.value !== null;
    // Mesma ideia para a área e o assunto (migração 013): só entram no INSERT
    // quando vieram no pedido.
    const extraColumns = [];
    const extraValues = [];
    const extraParams = [];
    if (withWeekdays) {
      extraColumns.push('mission_weekdays');
      extraParams.push(weekdays.value);
      extraValues.push(`$${14 + extraParams.length}::smallint[]`);
    }
    const withArea = areaChoice.value !== null || subjectChoice.value !== null;
    if (areaChoice.value !== null) {
      extraColumns.push('area');
      extraParams.push(areaChoice.value);
      extraValues.push(`$${14 + extraParams.length}`);
    }
    if (subjectChoice.value !== null) {
      extraColumns.push('subject');
      extraParams.push(subjectChoice.value);
      extraValues.push(`$${14 + extraParams.length}`);
    }
    // Contexto (migração 021): só entra no INSERT quando veio.
    const withContext = contextChoice.value !== null;
    if (withContext) {
      extraColumns.push('context');
      extraParams.push(contextChoice.value);
      extraValues.push(`$${14 + extraParams.length}`);
    }
    // Direção e «quando der vontade» (migração 026): só entram no INSERT
    // quando vieram; sem eles o INSERT é o de antes e funciona sem a 026.
    const withDirection = directionChoice.value !== null;
    if (withDirection) {
      extraColumns.push('direction');
      extraParams.push(directionChoice.value);
      extraValues.push(`$${14 + extraParams.length}`);
    }
    if (urgeChoice.value !== null) {
      extraColumns.push('urge_plan');
      extraParams.push(urgeChoice.value);
      extraValues.push(`$${14 + extraParams.length}`);
    }
    const result = await client.query(
      `INSERT INTO missions (
         user_id, title, category, level, mode, match_preference, description,
         daily_minimum, commitment_window, why_it_matters, fallback_plan, proof_mode,
         study_focus, study_current_stage, study_target_outcome${extraColumns.map((c) => `, ${c}`).join('')}
       )
       VALUES ($1, $2, $3, $4, 'solo', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14${extraValues.map((v) => `, ${v}`).join('')})
       RETURNING *`,
      [
        userId,
        title,
        category,
        level || 'iniciante',
        requestedMode === 'solo' ? null : requestedMode,
        description || null,
        dailyMinimum || null,
        janela.value,
        why_it_matters || null,
        fallback_plan || null,
        proof_mode || 'self_report',
        study_focus || null,
        study_current_stage || null,
        study_target_outcome || null,
        ...extraParams
      ]
    ).catch((err) => {
      // 42703 = coluna não existe: a migração 004 (dias) ou a 013 (área)
      // ainda não foi aplicada. O INSERT falhou inteiro, então nada foi criado.
      // A mensagem do Postgres diz qual coluna faltou.
      if (err && err.code === '42703') {
        const message = String(err.message || '');
        if (withContext && /"context"/.test(message)) err.missionContextMissing = true;
        const areaColumn = /"(area|subject)"/.test(message);
        if (withDirection && /"(direction|urge_plan)"/.test(message)) err.missionDirectionMissing = true;
        else if (withArea && (areaColumn || !withWeekdays)) err.missionAreaMissing = true;
        else if (withWeekdays) err.missionWeekdaysMissing = true;
      }
      throw err;
    });

    const now = new Date();
    const endsAt = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000);
    const activated = await client.query(
      `UPDATE missions
       SET status = 'active', started_at = $1, ends_at = $2, duration_days = $4
       WHERE id = $3
       RETURNING *`,
      [now, endsAt, result.rows[0].id, durationDays]
    );
    await client.query('COMMIT');
    committed = true;
    client.release();
    client = null;

    let mission = activated.rows[0];
    const matchingEnabled = isMatchingEnabled();
    // Suspensa cria a missão e segue sozinha.
    const match = matchingEnabled && mission.match_preference && !req.suspended
      ? await tryMatchMission(mission, userId, db)
      : null;
    if (match) mission = match.currentMission;

    return res.status(201).json({
      mission: publicMission(mission),
      matched: !!match,
      matchedWith: match ? match.partnerMission.user_id : null,
      matchingEnabled,
      message: match
        ? 'Par encontrado. A tua missão continua com o progresso atual.'
        : matchingEnabled && mission.match_preference
          ? 'A missão começou em solo. Vamos procurar alguém compatível enquanto segues.'
          : 'Missao solo criada.'
    });
  } catch (err) {
    if (err && err.missionContextMissing === true) {
      return res.status(503).json({ error: CONTEXT_UNAVAILABLE_MESSAGE, code: 'context_unavailable' });
    }
    if (err && err.missionDirectionMissing === true) {
      return res.status(503).json({ error: DIRECTION_UNAVAILABLE_MESSAGE, code: 'direction_unavailable' });
    }
    if (err && err.missionAreaMissing === true) {
      return res.status(503).json({
        error: 'A escolha da área da missão ainda não está disponível. Crie a missão sem escolher a área ou tente mais tarde.',
        code: 'area_unavailable'
      });
    }
    if (err && err.missionWeekdaysMissing === true) {
      return res.status(503).json({
        error: 'A escolha dos dias da missão ainda não está disponível. Crie a missão sem escolher os dias ou tente mais tarde.'
      });
    }
    res.status(500).json({ error: 'Erro ao criar missao.' });
  } finally {
    if (client) {
      if (!committed) {
        try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
      }
      client.release();
    }
  }
});

router.get('/:id', auth, async (req, res) => {
  try {
    await healPairedMissionParticipants();
    await healWaitingSoloMissions();

    const result = await db.query(
      `SELECT m.*,
              u1.username AS user_name,
              u2.username AS partner_name,
              ${avatarSql('u1')} AS user_avatar,
              ${avatarSql('u2')} AS partner_avatar
       FROM missions m
       LEFT JOIN users u1 ON m.user_id = u1.id
       LEFT JOIN users u2 ON m.partner_id = u2.id
       WHERE m.id = $1
         AND ${missionParticipantWhere('m', '$2')}`,
      [req.params.id, req.user.userId]
    );

    if (!result.rows[0]) {
      return res.status(404).json({ error: 'Missao nao encontrada.' });
    }

    const clock = await reminderClock(req.user.userId);
    const row = result.rows[0];
    row.user_avatar = cleanAvatar(row.user_avatar);
    row.partner_avatar = cleanAvatar(row.partner_avatar);
    res.json(withMissionDay(row, clock, deviceTimezoneFromRequest(req), new Date(), req.user.userId));
  } catch (err) {
    res.status(500).json({ error: 'Erro ao obter missao.' });
  }
});

router.get('/', auth, async (req, res) => {
  try {
    await healPairedMissionParticipants();
    await healWaitingSoloMissions();

    const result = await db.query(
      `SELECT m.*,
        u2.username AS partner_name,
        ${avatarSql('u2')} AS partner_avatar,
        COALESCE(counterpart.user_id, m.partner_id) AS counterpart_user_id,
        counterpart.id AS partner_mission_id,
        pair.started_at AS match_started_at,
        COALESCE(counterpart.started_at, m.partner_started_at, m.started_at) AS partner_started_at,
        CASE WHEN pair.id IS NOT NULL THEN (
          SELECT COUNT(*) FROM checkins own_checkin
          WHERE own_checkin.mission_id = m.id
            AND own_checkin.user_id = m.user_id
            AND own_checkin.completed = true
            AND own_checkin.created_at >= pair.started_at
        ) ELSE m.user_score END AS user_score,
        CASE WHEN pair.id IS NOT NULL THEN (
          SELECT COUNT(*) FROM checkins partner_checkin
          WHERE partner_checkin.mission_id = counterpart.id
            AND partner_checkin.user_id = counterpart.user_id
            AND partner_checkin.completed = true
            AND partner_checkin.created_at >= pair.started_at
        ) ELSE m.partner_score END AS partner_score,
        (
          SELECT MAX(c.day_number)
          FROM checkins c
          WHERE c.mission_id = COALESCE(counterpart.id, m.id)
            AND c.completed = true
            AND c.user_id = COALESCE(counterpart.user_id, m.partner_id)
       ) AS partner_last_checkin_day,
       (SELECT MAX(c.created_at)
        FROM checkins c
        WHERE c.mission_id = COALESCE(counterpart.id, m.id)
          AND c.user_id = COALESCE(counterpart.user_id, m.partner_id)
          AND c.completed = true) AS partner_last_checkin_at
       FROM missions m
       LEFT JOIN mission_matches pair
         ON pair.status = 'active' AND (pair.mission_a_id = m.id OR pair.mission_b_id = m.id)
       LEFT JOIN missions counterpart
         ON counterpart.id = CASE
           WHEN pair.mission_a_id = m.id THEN pair.mission_b_id
           WHEN pair.mission_b_id = m.id THEN pair.mission_a_id
           ELSE NULL
         END
       LEFT JOIN users u1 ON m.user_id = u1.id
       LEFT JOIN users u2 ON u2.id = COALESCE(counterpart.user_id, m.partner_id)
       WHERE (
         m.user_id = $1
         OR (m.partner_id = $1 AND pair.id IS NULL)
       ) AND m.status <> 'merged'
       ORDER BY m.created_at DESC`,
      [req.user.userId]
    );

    const clock = await reminderClock(req.user.userId);
    const now = new Date();
    const deviceTimezone = deviceTimezoneFromRequest(req);
    res.json(result.rows.map(mission => withMissionDay({
      ...mission,
      partner_avatar: cleanAvatar(mission.partner_avatar),
      matching_enabled: isMatchingEnabled()
    }, clock, deviceTimezone, now, req.user.userId)));
  } catch (err) {
    res.status(500).json({ error: 'Erro ao listar missoes.' });
  }
});

// ============================================
// CONTEXTO DA MISSÃO (decisão de 01/12)
// PATCH /api/missions/:id/context   Body: { context }  (vazio apaga)
// Só o dono da missão (parceiro e estranho: 404, sem revelar): quem não pode
// ler a descrição também não a troca nem a apaga. Filtro de crise antes de tudo:
// com alerta, nada é gravado. Gravar o contexto não gasta as 4 respostas do
// Grande Irmão (é outra rota). Antes da 021: 503 calmo.
// ============================================
router.patch('/:id/context', auth, async (req, res) => {
  const userId = req.user.userId;
  const raw = req.body ? req.body.context : undefined;
  // Texto enorme: o 400 de «longo demais» antes de qualquer filtro.
  if (tooLongToFilter(raw)) return res.status(400).json({ error: CONTEXT_TOO_LONG_MESSAGE, code: 'context_too_long' });
  const crisis = typeof raw === 'string' ? classifyNote(raw) : null;
  if (crisis) {
    // Crise pausa os avisos por 24 h (sem guardar o motivo; falha não quebra).
    await pausarAvisosPorCrise(db, userId);
    return res.status(200).json({ saved: false, crisis: true, crisis_level: crisis, message: CONTEXT_CRISIS_MESSAGE });
  }
  if (raw === undefined) return res.status(400).json({ error: CONTEXT_NOT_TEXT_MESSAGE, code: 'invalid_context' });
  const choice = parseContext(raw);
  if (!choice.ok) return res.status(400).json({ error: choice.error, code: choice.code });
  const missionId = Number(req.params.id);
  if (!Number.isInteger(missionId) || missionId < 1 || missionId > 2147483647) {
    return res.status(404).json({ error: 'Missão não encontrada.' });
  }
  // Teto do dia (5 gravações): gravar não gasta as respostas do assistente,
  // mas também não pode virar chat de graça.
  if (!reserveContextSave(userId)) {
    return res.status(429).json({ error: CONTEXT_LIMIT_MESSAGE, code: 'context_limit' });
  }
  let saved = false;
  try {
    // Missão terminada não guarda contexto novo (decisão de 01/12: o
    // contexto sai no fim da missão). Esvaziar ($4) vale sempre.
    const clearing = choice.value === null;
    const result = await db.query(
      `UPDATE missions m SET context = $3
       WHERE m.id = $1 AND m.user_id = $2
         AND ($4::boolean OR m.status NOT IN (${FINAL_STATUS_SQL}))
       RETURNING m.id, m.context`,
      [missionId, userId, choice.value, clearing]
    );
    if (!result.rows[0]) {
      if (!clearing) {
        const ended = await db.query(
          `SELECT 1 FROM missions m
           WHERE m.id = $1 AND m.user_id = $2
             AND m.status IN (${FINAL_STATUS_SQL})
           LIMIT 1`,
          [missionId, userId]
        );
        if (ended.rows[0]) return res.status(409).json({ error: CONTEXT_ENDED_MESSAGE, code: 'mission_ended' });
      }
      return res.status(404).json({ error: 'Missão não encontrada.' });
    }
    saved = true;
    // A próxima pergunta não pede o contexto de novo (sem loop).
    markContextSaved(userId, missionId);
    res.json({
      saved: true,
      context: result.rows[0].context,
      message: result.rows[0].context === null ? CONTEXT_CLEARED_MESSAGE : CONTEXT_SAVED_MESSAGE
    });
  } catch (err) {
    if (err && err.code === '42703') {
      return res.status(503).json({ error: CONTEXT_UNAVAILABLE_MESSAGE, code: 'context_unavailable' });
    }
    res.status(500).json({ error: 'Não deu para guardar a descrição agora. Tente de novo daqui a pouco.' });
  } finally {
    // Só conta no teto o que foi gravado de verdade.
    if (!saved) releaseContextSave(userId);
  }
});

// ============================================
// QUANDO E ONDE DO CONTRATO (Parte 5, 13/12)
// PATCH /api/missions/:id/commitment-window   Body: { commitment_window }  (vazio apaga)
// Só o dono da missão (parceiro e estranho: 404, sem revelar).
// Filtro de crise antes de tudo: com alerta, nada é gravado.
// Texto livre, opcional, nunca GPS. Até 120 letras (a coluna é VARCHAR(120)).
// ============================================
router.patch('/:id/commitment-window', auth, async (req, res) => {
  const userId = req.user.userId;
  const raw = req.body ? req.body.commitment_window : undefined;
  // Texto enorme: o 400 de «longo demais» antes de qualquer filtro.
  if (tooLongToFilter(raw)) return res.status(400).json({ error: COMMITMENT_WINDOW_TOO_LONG_MESSAGE, code: 'commitment_window_too_long' });
  const crisis = typeof raw === 'string' ? classifyNote(raw) : null;
  if (crisis) {
    // Crise pausa os avisos por 24 h (sem guardar o motivo; falha não quebra).
    await pausarAvisosPorCrise(db, userId);
    return res.status(200).json({
      saved: false,
      crisis: true,
      crisis_level: crisis,
      message: COMMITMENT_WINDOW_CRISIS_MESSAGE
    });
  }
  const choice = parseCommitmentWindow(raw);
  if (!choice.ok) return res.status(400).json({ error: choice.error, code: choice.code });
  const missionId = Number(req.params.id);
  if (!Number.isInteger(missionId) || missionId < 1 || missionId > 2147483647) {
    return res.status(404).json({ error: 'Missão não encontrada.' });
  }
  try {
    const result = await db.query(
      `UPDATE missions SET commitment_window = $3
       WHERE id = $1 AND user_id = $2
       RETURNING commitment_window`,
      [missionId, userId, choice.value]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Missão não encontrada.' });
    res.json({
      saved: true,
      commitment_window: result.rows[0].commitment_window,
      message: result.rows[0].commitment_window === null ? COMMITMENT_WINDOW_CLEARED_MESSAGE : COMMITMENT_WINDOW_SAVED_MESSAGE
    });
  } catch (err) {
    res.status(500).json({ error: 'Não deu para guardar o «quando e onde» agora. Tente de novo daqui a pouco.' });
  }
});

// ============================================
// TROCA ÚNICA: MISSÃO VIRA «DE PARAR» (Parte 5, 18/12; migração 026)
// POST /api/missions/:id/direction   Body: { direction: 'menos', daily_minimum?, urge_plan? }
// Só o dono (parceiro e estranho: 404, sem revelar). Só missão ativa, nunca
// Rival, uma vez por missão. Não mexe em started_at nem nos check-ins: os
// dias continuam. Duo: o parceiro recebe o aviso (notification_log + push).
// Filtro de crise nos textos antes de tudo: com alerta, nada é gravado.
// Antes da 026: 503 calmo, nada gravado.
// ============================================
router.post('/:id/direction', auth, async (req, res) => {
  const userId = req.user.userId;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (body.direction !== 'menos') {
    return res.status(400).json({ error: SWITCH_ONLY_STOP_MESSAGE, code: 'invalid_direction' });
  }
  const textos = { daily_minimum: stopLimitText(body.daily_minimum), urge_plan: body.urge_plan };
  const tooLong = missionTooLong(textos);
  if (tooLong) return res.status(400).json(tooLong);
  const crisisLevel = missionCrisisLevel(textos);
  if (crisisLevel) await pausarAvisosPorCrise(db, req.user.userId);
  if (crisisLevel) {
    return res.status(200).json({ saved: false, crisis: true, crisis_level: crisisLevel, message: SWITCH_CRISIS_MESSAGE });
  }
  let limite = null;
  if (textos.daily_minimum !== undefined && textos.daily_minimum !== null) {
    if (typeof textos.daily_minimum !== 'string') {
      return res.status(400).json({ error: 'O limite precisa ser um texto. Escreva de novo e envie.', code: 'invalid_daily_minimum' });
    }
    limite = textos.daily_minimum.trim() || null;
  }
  const urgeChoice = parseUrgePlan(textos.urge_plan);
  if (!urgeChoice.ok) return res.status(400).json({ error: urgeChoice.error, code: urgeChoice.code });
  const missionId = Number(req.params.id);
  if (!Number.isInteger(missionId) || missionId < 1 || missionId > 2147483647) {
    return res.status(404).json({ error: SWITCH_NOT_FOUND_MESSAGE, code: 'not_found' });
  }

  let client;
  let finished = false;
  try {
    client = await db.connect();
    await client.query('BEGIN');
    // «Quando der vontade» na troca: só com o sim da tela 5-C. A linha da
    // pessoa é travada ANTES da missão (mesma ordem do check-in e da
    // retirada do consentimento). A troca sem esse texto não depende dele.
    if (urgeChoice.value !== null) {
      const consent = await healthConsentState(client, userId, { lock: 'share' });
      if (consent.available && !consent.granted) {
        await client.query('ROLLBACK');
        finished = true;
        return res.status(403).json({ error: URGE_PLAN_CONSENT_MESSAGE, code: 'health_consent_required' });
      }
    }
    // to_jsonb: a leitura funciona antes da 026 e diz se as colunas existem.
    const lockedRes = await client.query(
      `SELECT m.id, m.user_id, m.partner_id, m.mode, m.match_preference, m.status,
              (to_jsonb(m) ? 'direction_switched_at') AS has_direction_columns,
              to_jsonb(m) ->> 'direction' AS direction,
              to_jsonb(m) ->> 'direction_switched_at' AS direction_switched_at
       FROM missions m
       WHERE m.id = $1 AND m.user_id = $2
       FOR UPDATE`,
      [missionId, userId]
    );
    const locked = lockedRes.rows[0];
    const deny = async (status, error, code) => {
      await client.query('ROLLBACK');
      finished = true;
      return res.status(status).json({ error, code });
    };
    if (!locked) return deny(404, SWITCH_NOT_FOUND_MESSAGE, 'not_found');
    if (locked.status !== 'active') return deny(409, SWITCH_NOT_ACTIVE_MESSAGE, 'mission_not_active');
    if (locked.mode === 'rival' || locked.match_preference === 'rival') {
      return deny(409, SWITCH_RIVAL_MESSAGE, 'rival_no_switch');
    }
    // Em dupla, a troca e o limite escrito aparecem para o parceiro.
    if (locked.partner_id != null && await denySuspended(req, res, client)) {
      finished = true;
      return;
    }
    if (locked.has_direction_columns !== true) return deny(503, DIRECTION_UNAVAILABLE_MESSAGE, 'direction_unavailable');
    if (locked.direction_switched_at) return deny(409, SWITCH_ALREADY_MESSAGE, 'already_switched');
    if (locked.direction === 'menos') return deny(409, SWITCH_ALREADY_STOP_MESSAGE, 'already_stop');

    const updated = await client.query(
      `UPDATE missions
       SET direction = 'menos',
           direction_switched_at = NOW(),
           daily_minimum = COALESCE($3, daily_minimum),
           urge_plan = COALESCE($4, urge_plan)
       WHERE id = $1 AND user_id = $2 AND status = 'active' AND direction_switched_at IS NULL
       RETURNING *`,
      [missionId, userId, limite, urgeChoice.value]
    );
    if (!updated.rows[0]) return deny(409, SWITCH_ALREADY_MESSAGE, 'already_switched');
    await client.query('COMMIT');
    finished = true;
    client.release();
    client = null;

    // Duo: aviso ao parceiro, depois do COMMIT e sem derrubar a troca.
    let partnerNotified = false;
    if (locked.mode === 'parceiro' && locked.partner_id != null && Number(locked.partner_id) !== Number(userId)) {
      partnerNotified = await noticePartner(locked.partner_id, missionId, {
        kind: SWITCH_NOTICE_KIND, title: SWITCH_NOTICE_TITLE, body: SWITCH_NOTICE_BODY
      });
    }
    return res.json({
      saved: true,
      mission: hideCommitmentWindow(publicMission(updated.rows[0]), userId),
      partner_notified: partnerNotified,
      message: SWITCH_DONE_MESSAGE
    });
  } catch (err) {
    if (client && !finished) {
      try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
      finished = true;
    }
    if (err && err.code === '42703') {
      return res.status(503).json({ error: DIRECTION_UNAVAILABLE_MESSAGE, code: 'direction_unavailable' });
    }
    return res.status(500).json({ error: SWITCH_ERROR_MESSAGE });
  } finally {
    if (client) client.release();
  }
});

// ============================================
// TROCAR OS DIAS DA SEMANA (27/12; migração 032)
// POST /api/missions/:id/weekdays   Body: { mission_weekdays: [1, 2, 4, 5, 6] }
// Só o dono (parceiro e estranho: 404, sem revelar). Só missão ativa com dia
// livre, nunca Rival, uma vez por missão, com a mesma quantidade de dias.
// Vale a partir da próxima segunda (lib/weekday-change.js): hoje e os dias
// que passaram não mudam. Grava só o número do Dia e os dias novos.
// Duo por convite: a missão é uma só, então os dias mudam para os dois, e o
// parceiro recebe um aviso neutro. Antes da 032: 503 calmo, nada gravado.
// ============================================
router.post('/:id/weekdays', auth, async (req, res) => {
  const userId = req.user.userId;
  const respond = (code, detail) => {
    const [status, text] = WEEKDAYS_CHANGE_ERRORS[code];
    return res.status(status).json({ error: typeof text === 'function' ? text(detail) : text, code });
  };
  const wanted = req.body && typeof req.body === 'object' ? req.body.mission_weekdays : undefined;
  const chosen = validateMissionWeekdays(wanted);
  if (!chosen.ok || chosen.value === null) {
    return res.status(400).json({ error: chosen.error || MISSION_WEEKDAYS_FORMAT_MESSAGE, code: 'invalid_weekdays' });
  }
  const missionId = Number(req.params.id);
  if (!Number.isInteger(missionId) || missionId < 1 || missionId > 2147483647) return respond('not_found');

  let client;
  let finished = false;
  const deny = async (code, detail) => {
    await client.query('ROLLBACK');
    finished = true;
    return respond(code, detail);
  };
  try {
    client = await db.connect();
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '3s'");
    // A mesma trava do check-in: dois pedidos juntos, ou um check-in no meio,
    // esperam. to_jsonb: a leitura funciona antes da 032.
    const lockedRes = await client.query(
      `SELECT m.id, m.partner_id, m.mode, m.match_preference, m.status, m.started_at, m.duration_days,
              m.mission_weekdays,
              (to_jsonb(m) ? 'weekday_history') AS has_history_column,
              to_jsonb(m) -> 'weekday_history' AS weekday_history,
              EXISTS (
                SELECT 1 FROM mission_matches mm
                WHERE mm.status = 'active' AND (mm.mission_a_id = m.id OR mm.mission_b_id = m.id)
              ) AS matched
       FROM missions m
       WHERE m.id = $1 AND m.user_id = $2
       FOR UPDATE OF m`,
      [missionId, userId]
    );
    const locked = lockedRes.rows[0];
    if (!locked) return await deny('not_found');
    if (locked.status !== 'active') return await deny('mission_not_active');
    if (locked.mode === 'rival' || locked.match_preference === 'rival') return await deny('rival_no_change');
    // Em dupla, os dias mudam para os dois.
    if (locked.partner_id != null && await denySuspended(req, res, client)) {
      finished = true;
      return;
    }
    if (locked.has_history_column !== true) return await deny('weekdays_unavailable');
    if (locked.weekday_history != null) return await deny('already_changed');

    const partnerId = locked.mode === 'parceiro' && locked.partner_id != null
      && Number(locked.partner_id) !== Number(userId) ? Number(locked.partner_id) : null;
    // Par por mission_matches: cada um tem a sua missão e os seus dias.
    const shared = partnerId !== null && locked.matched !== true;
    const own = await reminderClock(userId, client);
    const partner = shared ? await reminderClock(partnerId, client) : null;
    const lastRes = await client.query(
      'SELECT MAX(day_number) AS last_day FROM checkins WHERE mission_id = $1',
      [missionId]
    );
    const plan = planWeekdayChange({
      mission: locked,
      newDays: chosen.value,
      timezones: { device: deviceTimezoneFromRequest(req), own: own.timezone, partners: partner ? [partner.timezone] : [] },
      lastCheckinDay: lastRes.rows[0] && lastRes.rows[0].last_day,
      // Depois da trava: se a espera passou da meia-noite, vale o dia de agora.
      now: new Date()
    });
    if (!plan.ok) return await deny(plan.code, plan.count);

    const updated = await client.query(
      `UPDATE missions
       SET weekday_history = $3::jsonb
       WHERE id = $1 AND user_id = $2 AND status = 'active' AND weekday_history IS NULL
       RETURNING *`,
      [missionId, userId, JSON.stringify([{ from_day: plan.fromDay, days: chosen.value }])]
    );
    if (!updated.rows[0]) return await deny('already_changed');
    await client.query('COMMIT');
    finished = true;
    client.release();
    client = null;

    // Depois do COMMIT e sem derrubar a troca. Sem motivo no texto.
    if (partnerId !== null) await noticePartner(partnerId, missionId, WEEKDAYS_NOTICE);
    return res.json({
      saved: true,
      from_day: plan.fromDay,
      starts_on: plan.startsOn,
      mission: hideCommitmentWindow(publicMission(updated.rows[0]), userId),
      message: weekdaysChangedMessage(plan.startsOn, shared)
    });
  } catch (err) {
    if (client && !finished) {
      try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
      finished = true;
    }
    return respond(err && err.code === '55P03' ? 'busy' : 'error');
  } finally {
    if (client) client.release();
  }
});

// Mesmo mecanismo do aviso de mensagem (routes/messages.js): reserva no
// notification_log (um por dia por missão) e manda o push do tipo «missão»
// (só sai para quem aceitou os avisos). Require tardio: routes/notifications
// liga o agendador de lembretes ao ser carregado.
async function noticePartner(partnerId, missionId, { kind, title, body }) {
  try {
    const claim = await db.query(
      `INSERT INTO notification_log (user_id, mission_id, kind)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, mission_id, kind, sent_on) DO NOTHING
       RETURNING id`,
      [partnerId, missionId, kind]
    );
    if (!claim.rows[0]) return false;
    const { sendNotification } = require('./notifications');
    await sendNotification(partnerId, title, body, SWITCH_NOTICE_URL, { kind: 'mission' });
    return true;
  } catch (_) {
    return false;
  }
}

router.post('/:id/match', auth, async (req, res) => {
  if (await denySuspended(req, res)) return;
  try {
    const missionRes = await db.query(
      `SELECT * FROM missions
       WHERE id = $1 AND user_id = $2 AND status = 'active'
       LIMIT 1`,
      [req.params.id, req.user.userId]
    );
    const mission = missionRes.rows[0];
    if (!mission) return res.status(404).json({ error: 'Missão ativa não encontrada.' });
    if (!isMatchingEnabled()) {
      return res.json({ matched: false, matchingEnabled: false, mission: publicMission(mission) });
    }
    if (!mission.match_preference) return res.json({ matched: false, mission: publicMission(mission) });

    const match = await tryMatchMission(mission, req.user.userId, db);
    if (!match) return res.json({ matched: false, mission: publicMission(mission) });
    res.json({ matched: true, matchingEnabled: true, mission: publicMission(match.currentMission), matchedWith: match.partnerMission.user_id });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao procurar um par compatível.' });
  }
});

router.delete('/:id/waiting', auth, async (req, res) => {
  const missionId = req.params.id;
  const userId = req.user.userId;

  try {
    const result = await db.query(
      `DELETE FROM missions
       WHERE id = $1 AND user_id = $2 AND status = 'waiting'
       RETURNING id`,
      [missionId, userId]
    );

    if (!result.rows[0]) {
      return res.status(404).json({ error: 'Missao em espera nao encontrada.' });
    }

    res.json({ success: true, message: 'Saíste da fila de espera.' });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao sair da fila.' });
  }
});

router.post('/:id/abandon', auth, async (req, res) => {
  const missionId = req.params.id;
  const userId = req.user.userId;

  try {
    const result = await db.query(
      `SELECT *
       FROM missions
       WHERE id = $1
         AND status = 'active'
         AND (user_id = $2 OR partner_id = $2)
       LIMIT 1`,
      [missionId, userId]
    );

    const mission = result.rows[0];

    // Num par de duas missões, cada pessoa encerra pela própria.
    if (!mission || await isOtherSideMission(db, mission, userId)) {
      return res.status(404).json({ error: 'Missao ativa nao encontrada.' });
    }

    if (await endLinkedMissionMatch(missionId, userId, { abandon: true })) {
      // A missão de quem saiu virou 'abandoned': o contexto sai (01/12).
      await clearEndedMissionContext(db, { missionId, userId });
      return res.json({ success: true, message: 'Saíste da missão. A outra pessoa continua em solo.' });
    }

    if (!mission.partner_id || mission.mode === 'solo') {
      if (mission.user_id !== userId) {
        return res.status(403).json({ error: 'Nao autorizado para encerrar esta missao.' });
      }

      await db.query(
        `UPDATE missions
         SET status = 'abandoned',
             ends_at = NOW()
         WHERE id = $1`,
        [missionId]
      );
      // Missão encerrada: o contexto e o resumo do assistente saem (01/12).
      await clearEndedMissionContext(db, { missionId, userId });

      return res.json({
        success: true,
        message: 'Missao solo encerrada.'
      });
    }

    // Duo na mesma missão: quem fica continua, sem o texto privado de quem
    // saiu, tudo numa transação (lib/duo-exit.js).
    if (!(await endSameMissionDuo(missionId, userId))) {
      return res.status(404).json({ error: 'Missao ativa nao encontrada.' });
    }

    res.json({
      success: true,
      message: 'Saíste da missão. A outra pessoa continua em solo.'
    });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao sair da missao.' });
  }
});

router.post('/:id/continue-solo', auth, async (req, res) => {
  const missionId = req.params.id;
  const userId = req.user.userId;

  try {
    const result = await db.query(
      `SELECT *
       FROM missions
       WHERE id = $1
         AND status = 'active'
         AND (user_id = $2 OR partner_id = $2)
       LIMIT 1`,
      [missionId, userId]
    );

    const mission = result.rows[0];

    // Num par de duas missões, cada pessoa encerra pela própria.
    if (!mission || await isOtherSideMission(db, mission, userId)) {
      return res.status(404).json({ error: 'Missao ativa nao encontrada.' });
    }

    if (await endLinkedMissionMatch(missionId, userId)) {
      return res.json({
        success: true,
        message: 'A missão agora continua em solo, sem perder o teu progresso.'
      });
    }

    if (!mission.partner_id || mission.mode === 'solo') {
      return res.status(400).json({ error: 'Esta missao ja esta em solo.' });
    }

    // Duo na mesma missão: a outra pessoa sai, com o texto privado dela, tudo
    // numa transação (lib/duo-exit.js).
    if (!(await endSameMissionDuo(missionId, userId, { stay: true }))) {
      return res.status(404).json({ error: 'Missao ativa nao encontrada.' });
    }

    res.json({
      success: true,
      message: 'A missão agora continua em solo, sem perder o teu progresso.'
    });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao continuar em solo.' });
  }
});

function missionLevelRank(level) {
  const normalized = String(level || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (normalized === 'iniciante') return 1;
  if (normalized === 'intermedio' || normalized === 'intermediario') return 2;
  if (normalized === 'avancado') return 3;
  return null;
}

async function tryMatchMission(currentMission, currentUserId, pool) {
  const requestedMode = currentMission.match_preference;
  const currentRank = missionLevelRank(currentMission.level);
  if (!['parceiro', 'rival'].includes(requestedMode) || !currentRank) return null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lockedCurrentRes = await client.query(
      `SELECT * FROM missions
       WHERE id = $1 AND user_id = $2 AND status = 'active'
         AND mode = 'solo' AND partner_id IS NULL
       FOR UPDATE`,
      [currentMission.id, currentUserId]
    );
    const lockedCurrent = lockedCurrentRes.rows[0];
    if (!lockedCurrent || lockedCurrent.match_preference !== requestedMode) {
      await client.query('COMMIT');
      return null;
    }
    // Missão de parar não entra no Rival (Parte 5): nem como quem procura.
    if (requestedMode === 'rival' && isStopMission(lockedCurrent)) {
      await client.query('COMMIT');
      return null;
    }

    // Bloqueio do chat (migração 011): quem bloqueou ou foi bloqueado nunca
    // vira par de novo. Antes da 011 a tabela não existe e não há bloqueio.
    const blocksRes = await client.query(
      "SELECT to_regclass('public.user_blocks') IS NOT NULL AS ready"
    );
    const blockClause = blocksRes.rows[0] && blocksRes.rows[0].ready === true
      ? `AND NOT EXISTS (
           SELECT 1 FROM user_blocks b
           WHERE (b.blocker_id = $3 AND b.blocked_id = m.user_id)
              OR (b.blocker_id = m.user_id AND b.blocked_id = $3)
         )`
      : '';

    // Item 5 da auditoria: Duo e Rival só casam missões com a mesma duração.
    // Missão antiga sem duration_days conta como 30, o mesmo padrão de ends_at.
    const currentDuration = lockedCurrent.duration_days === null || lockedCurrent.duration_days === undefined
      ? 30
      : Number(lockedCurrent.duration_days);

    const candidateRes = await client.query(
      `SELECT m.*
       FROM missions m
       WHERE m.status = 'active'
         AND m.mode = 'solo'
         AND m.match_preference = $1
         AND LOWER(BTRIM(m.category)) = LOWER(BTRIM($2))
         AND m.user_id <> $3
         AND m.partner_id IS NULL
         AND COALESCE(m.duration_days, 30) = $5
         ${blockClause}
         AND NOT EXISTS (
           SELECT 1 FROM users su WHERE su.id = m.user_id AND ${suspendedSql('su')}
         )
         AND NOT EXISTS (
           SELECT 1 FROM mission_matches mm
           WHERE mm.status = 'active'
             AND (mm.mission_a_id = m.id OR mm.mission_b_id = m.id)
         )
         AND CASE
           WHEN LOWER(TRANSLATE(BTRIM(m.level), 'íéâãá', 'ieaaa')) = 'iniciante' THEN 1
           WHEN LOWER(TRANSLATE(BTRIM(m.level), 'íéâãá', 'ieaaa')) IN ('intermedio', 'intermediario') THEN 2
           WHEN LOWER(TRANSLATE(BTRIM(m.level), 'íéâãá', 'ieaaa')) = 'avancado' THEN 3
           ELSE NULL
         END BETWEEN GREATEST(1, $4 - 1) AND LEAST(3, $4 + 1)
       ORDER BY CASE
           WHEN CASE
             WHEN LOWER(TRANSLATE(BTRIM(m.level), 'íéâãá', 'ieaaa')) = 'iniciante' THEN 1
             WHEN LOWER(TRANSLATE(BTRIM(m.level), 'íéâãá', 'ieaaa')) IN ('intermedio', 'intermediario') THEN 2
             WHEN LOWER(TRANSLATE(BTRIM(m.level), 'íéâãá', 'ieaaa')) = 'avancado' THEN 3
             ELSE NULL
           END = $4 THEN 0 ELSE 1 END,
         m.created_at ASC
       LIMIT 1
       FOR UPDATE OF m SKIP LOCKED`,
      [requestedMode, lockedCurrent.category, currentUserId, currentRank, currentDuration]
    );
    const candidate = candidateRes.rows[0];
    // ... nem como quem é achado (defesa extra; a criação já nega).
    if (!candidate || (requestedMode === 'rival' && isStopMission(candidate))) {
      await client.query('COMMIT');
      return null;
    }

    // Início do par com o relógio do banco (NOW(), o mesmo de
    // messages.created_at), nunca com o do Node: um TIMESTAMP sem fuso gravado
    // a partir de um Date do Node pode ficar horas à frente e esconder as
    // primeiras mensagens do par (revisão do Argos no PR 35). Na mesma
    // transação, NOW() é o mesmo instante nas três linhas.
    const matchRes = await client.query(
      `INSERT INTO mission_matches (mission_a_id, mission_b_id, mode, started_at)
       VALUES ($1, $2, $3, NOW())
       RETURNING started_at`,
      [lockedCurrent.id, candidate.id, requestedMode]
    );
    const now = matchRes.rows[0] ? matchRes.rows[0].started_at : null;
    await client.query(
      `UPDATE missions
       SET mode = $1, partner_id = $2, pair_started_at = NOW()
       WHERE id = $3`,
      [requestedMode, candidate.user_id, lockedCurrent.id]
    );
    await client.query(
      `UPDATE missions
       SET mode = $1, partner_id = $2, pair_started_at = NOW()
       WHERE id = $3`,
      [requestedMode, currentUserId, candidate.id]
    );
    await client.query('COMMIT');
    // Decisão de 07/12: aviso de mensagem ligado de fábrica nas duplas novas,
    // menos para quem desligou de propósito. Depois do COMMIT; falha não
    // desfaz o par (lib/message-notice-default.js).
    await turnOnMessageNoticeForPair(client, currentUserId, candidate.user_id);

    return {
      currentMission: { ...lockedCurrent, mode: requestedMode, partner_id: candidate.user_id, pair_started_at: now },
      partnerMission: candidate
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = router;
module.exports.MISSION_TEXT_FIELDS = MISSION_TEXT_FIELDS;
module.exports.MISSION_LEVELS = MISSION_LEVELS;
module.exports.PROOF_MODES = PROOF_MODES;
// Usadas pelo bloqueio do chat (routes/messages.js) e pelos testes.
module.exports.endLinkedMissionMatch = endLinkedMissionMatch;
module.exports.endMatchInTransaction = endMatchInTransaction;
module.exports.tryMatchMission = tryMatchMission;
