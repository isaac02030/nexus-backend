// ============================================
// NEXUS — Rotas de Check-ins
// Registo diário de progresso + pontuação
// ============================================

const express  = require('express');
const { db } = require('../lib/db');
const auth     = require('../middleware/auth');
const {
  DIFFICULT_DAY_LIMIT,
  DIFFICULT_MINIMUM_MESSAGE,
  validateDifficultDay
} = require('../lib/difficult-days');
const { calculateRecoveryState } = require('../lib/recovery-state');
const {
  FREE_DAY_CHECKIN_MESSAGE,
  countMissionDays,
  currentStreak,
  hasChosenWeekdays,
  lastMissionDay,
  normalizeStoredWeekdays,
  normalizeWeekdayHistory,
  splitDoneDays
} = require('../lib/mission-days');
// Nota do check-in: o filtro de crise de sempre + a lista de transtorno
// alimentar (sem o AVISO CALMO, que é só da comunidade).
const { checkCheckinNote, crisisResponseFields } = require('../lib/eating-filter');
const { validateNoteLimit, tooLongToFilter, NOTE_TOO_LONG_MESSAGE } = require('../lib/note-limit');
const { notesAllowed } = require('../lib/note-consent');
const { pausarAvisosPorCrise } = require('../lib/reminder-pause');
const { healthConsentState, RELAPSE_CONSENT_MESSAGE } = require('../lib/health-consent');
const router   = express.Router();

function missionParticipantWhere(alias = 'm', userParam = '$2') {
  return `(
    ${alias}.user_id = ${userParam}
    OR ${alias}.partner_id = ${userParam}
  )`;
}

// Minutos desde a meia-noite no fuso da missão. A janela de ontem fecha às 12h.
function minutosLocais(now, zone) {
  try {
    const partes = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(now);
    const hora = Number((partes.find((p) => p.type === 'hour') || {}).value || 0) % 24;
    const minuto = Number((partes.find((p) => p.type === 'minute') || {}).value || 0);
    return hora * 60 + minuto;
  } catch (erro) {
    return 12 * 60; // sem fuso confiável, a janela fecha
  }
}

function getProofValidation(proofMode, note) {
  const text = (note || '').trim();

  if (proofMode === 'workout_proof' && text.length < 8) {
    return 'Esta missao exige uma prova curta antes do check-in.';
  }

  if (proofMode === 'study_note' && text.length < 12) {
    return 'Esta missao de estudo exige uma nota curta com o que estudaste hoje.';
  }

  if (proofMode === 'artifact_note' && text.length < 12) {
    return 'Esta missao exige um registo curto do que produziste hoje.';
  }

  if (proofMode === 'text_note' && text.length < 8) {
    return 'Esta missao exige uma nota curta antes do check-in.';
  }

  return null;
}

// Pontos do Rival (decisão de 26/11): 10 por dia cumprido, sem bônus.
const { POINTS_PER_DAY, rivalPoints } = require('../lib/rival-points');
const { missionDayContext } = require('../lib/mission-today');
const { deviceTimezoneFromRequest } = require('../lib/reminder-schedule');
const { clearEndedMissionContext } = require('../lib/mission-context-cleanup');
const { awardDayCoin, previousDateKey } = require('../lib/coins');
const { canSeeField } = require('../lib/mission-public');
const { isOtherSideMission } = require('../lib/mission-participation');

// Recaída na missão de parar (Parte 5, 18/12; migração 026): a pessoa
// registra o dia dizendo que passou do limite. O dia conta e a sequência não
// zera; a marca (relapse) e a nota são só do autor. Só na missão «menos»,
// nunca no Rival, nunca junto do dia difícil nem do registro de ontem.
// Frases: PROPOSTAS para o sim do dono do projeto.
const RELAPSE_INVALID_MESSAGE = 'Não deu para entender o registro. Toque de novo em uma das opções.';
const RELAPSE_ONLY_STOP_MESSAGE = '«Passei do limite» é só para missão de parar.';
const RELAPSE_RIVAL_MESSAGE = 'No Rival não existe «passei do limite».';
const RELAPSE_WITH_DIFFICULT_MESSAGE = 'Escolha uma opção só: dia difícil ou passou do limite.';
const RELAPSE_YESTERDAY_MESSAGE = '«Passei do limite» entra só no registro de hoje.';
const RELAPSE_UNAVAILABLE_MESSAGE = 'Ainda não dá para registrar «passei do limite». Tente mais tarde.';
const RELAPSE_SAVED_MESSAGE = 'Registrado. Passar do limite não zera seus dias. Amanhã continua.';

function isDifficultDay(row) {
  return row.is_difficult === true;
}

function withDifficultFlag(row) {
  return {
    ...row,
    difficult: isDifficultDay(row)
  };
}

// reminderClock e missionDayContext vêm de lib/mission-today.js (o mesmo
// cálculo que o Grande Irmão usa para saber se hoje é dia livre).

function isOpenDay(dayNumber, durationDays) {
  return Number.isInteger(dayNumber) && dayNumber >= 1 && dayNumber <= Number(durationDays);
}

function sameId(left, right) {
  return right != null && Number(left) === Number(right);
}

// Dias livres ficam fora do Brio: não entram no denominador da consistência
// e não contam como falta para a recuperação.
function calculateBrio(doneDays, todayDay, streak, isMissionDay = () => true) {
  const completedDays = [...doneDays].filter(day => isMissionDay(day)).length;
  const totalDays = Math.max(countMissionDays(todayDay, isMissionDay), 1);
  const consistency = Math.round((completedDays / totalDays) * 100);

  let recoveredAfterMiss = false;
  let seenMiss = false;
  for (let day = 1; day <= todayDay; day++) {
    if (!isMissionDay(day)) continue;
    if (doneDays.has(day)) {
      if (seenMiss) {
        recoveredAfterMiss = true;
        break;
      }
    } else {
      seenMiss = true;
    }
  }

  const consistencyPart = Math.round(consistency * 0.6);
  const streakPart = Math.min(streak * 6, 24);
  const recoveryPart = completedDays === 0 ? 0 : (recoveredAfterMiss ? 16 : 8);
  const brio = Math.min(100, consistencyPart + streakPart + recoveryPart);

  return { brio, consistency, recovered: recoveredAfterMiss };
}

// Campos de crise que vão em TODA resposta deste pedido quando o filtro
// dispara (sucesso ou erro), para o site abrir a tela de ajuda.
// Sem disparo, a resposta fica igual à de antes. A lista de transtorno
// alimentar acrescenta crisis_kind (o site escolhe a tela por ele).
function crisisFields(check) {
  return crisisResponseFields(check);
}

router.post('/', auth, async (req, res) => {
  const { mission_id, difficult, for_day, relapse } = req.body;
  const userId = req.user.userId;
  const wantsDifficult = difficult === true;
  if (relapse !== undefined && relapse !== null && typeof relapse !== 'boolean') {
    return res.status(400).json({ error: RELAPSE_INVALID_MESSAGE, code: 'invalid_relapse' });
  }
  const wantsRelapse = relapse === true;
  if (wantsRelapse && wantsDifficult) {
    return res.status(400).json({ error: RELAPSE_WITH_DIFFICULT_MESSAGE, code: 'relapse_with_difficult' });
  }
  if (wantsRelapse && for_day != null) {
    return res.status(400).json({ error: RELAPSE_YESTERDAY_MESSAGE, code: 'relapse_yesterday' });
  }
  // Registrar ontem (Parte 3): só a palavra "yesterday", nunca número nem data.
  const forYesterday = for_day === 'yesterday';
  if (for_day != null && !forYesterday) {
    return res.status(400).json({ error: 'Só dá para registrar o dia de ontem.' });
  }
  if (forYesterday && wantsDifficult) {
    return res.status(400).json({ error: 'O dia difícil não entra no registro de ontem.' });
  }

  // Filtro de crise antes de tudo. Se dispara, a nota é descartada aqui:
  // não vai para o banco, nem para log, nem para a IA (que lê do banco).
  // O check-in segue sem penalidade e sem exigir a prova escrita.
  // Roda com ou sem consentimento para guardar a nota (o texto recebido é
  // lido sempre; guardar é outra coisa, decidida em recordCheckin).
  // Nota enorme: o 400 de «frase longa» antes de qualquer filtro (nada gravado).
  if (tooLongToFilter(req.body.note)) return res.status(400).json({ error: NOTE_TOO_LONG_MESSAGE });
  const crisisCheck = checkCheckinNote(req.body.note);
  const crisisLevel = crisisCheck ? crisisCheck.level : null;
  // Crise pausa os avisos por 24 h (sem guardar o motivo; falha não quebra o check-in).
  if (crisisLevel) await pausarAvisosPorCrise(db, req.user.userId);
  const note = crisisLevel ? null : req.body.note;
  const reply = (status, body) => res.status(status).json({ ...body, ...crisisFields(crisisCheck) });

  if (!mission_id) {
    return reply(400, { error: 'mission_id é obrigatório.' });
  }

  try {
    const missionRes = await db.query(
      `SELECT * FROM missions m
       WHERE id = $1
         AND ${missionParticipantWhere('m', '$2')}`,
      [mission_id, userId]
    );

    const mission = missionRes.rows[0];
    // Cada pessoa registra na própria missão. Fica antes das outras conferências.
    if (!mission || await isOtherSideMission(db, mission, userId)) {
      return reply(404, { error: 'Missão não encontrada.' });
    }
    if (mission.status !== 'active') return reply(400, { error: 'Missão não está ativa.' });
    // Recaída: só missão de parar (direction vem do SELECT *; antes da 026 não
    // existe, então nenhuma missão é de parar) e nunca no Rival.
    if (wantsRelapse) {
      // Rival em par (mode) ou esperando par (match_preference), como a troca.
      if (mission.mode === 'rival' || mission.match_preference === 'rival') {
        return reply(400, { error: RELAPSE_RIVAL_MESSAGE, code: 'relapse_rival' });
      }
      if (mission.direction !== 'menos') return reply(400, { error: RELAPSE_ONLY_STOP_MESSAGE, code: 'relapse_only_stop' });
    }
    // Dia livre: sem check-in, antes de olhar nota e prova. Só consulta o
    // relógio quando a missão tem dias escolhidos. A trava confere de novo.
    const now = new Date();
    let deviceTimezone = deviceTimezoneFromRequest(req);
    // Registrar ontem: o fuso gravado manda (o do pedido podia esticar a janela
    // até ~26h). Sem fuso gravado, aceitamos o do pedido (risco documentado).
    if (forYesterday) {
      try {
        const fuso = await db.query('SELECT timezone FROM users WHERE id = $1', [userId]);
        const salvo = fuso.rows[0] && fuso.rows[0].timezone;
        if (salvo) deviceTimezone = salvo;
      } catch (erroFuso) { /* segue com o do pedido */ }
    }
    if (!forYesterday && hasChosenWeekdays(mission)) {
      const today = await missionDayContext(mission, userId, db, now, deviceTimezone);
      if (isOpenDay(today.dayNumber, mission.duration_days) && !today.isMissionDay(today.dayNumber)) {
        return reply(400, { error: FREE_DAY_CHECKIN_MESSAGE, free_day: true });
      }
    }
    // Limite de 280 caracteres, depois do filtro de crise (nota com crise
    // já virou null acima) e depois de conferir que a pessoa é da missão.
    const noteError = validateNoteLimit(note);
    if (noteError) return reply(400, { error: noteError });
    // Dia difícil: o mínimo do contrato continua, mas a prova é um toque
    // («Fiz o mínimo», campo minimum_done: true). A frase fica opcional.
    // O check-in comum continua a exigir a prova do contrato.
    if (wantsDifficult && req.body.minimum_done !== true) {
      return reply(400, { error: DIFFICULT_MINIMUM_MESSAGE });
    }
    const proofError = (crisisLevel || wantsDifficult || wantsRelapse)
      ? null
      : getProofValidation(mission.proof_mode, note);
    if (proofError) {
      return reply(400, { error: proofError });
    }

    // Comum e difícil usam a mesma transação e a mesma trava da missão.
    // O dia é calculado depois da trava, para dois pedidos não somarem
    // o ponto duas vezes nem passarem de 4 ou de 2 seguidos.
    // A nota (já validada acima: tamanho, prova) só é GRAVADA com o
    // consentimento da pessoa, lido no servidor dentro da transação.
    const recorded = await recordCheckin({
      mission, userId, note, wantsDifficult, wantsRelapse, clearNote: Boolean(crisisLevel), now, deviceTimezone, forYesterday
    });
    return reply(recorded.status, recorded.body);

  } catch (err) {
    // Sem log do erro aqui: nada do pedido (nem a nota) vai para o console.
    reply(500, { error: 'Erro ao registar check-in.' });
  }
});

router.get('/:missionId', auth, async (req, res) => {
  try {
    const missionRes = await db.query(
      `SELECT * FROM missions m
       WHERE m.id = $1 AND ${missionParticipantWhere('m', '$2')}`,
      [req.params.missionId, req.user.userId]
    );
    if (!missionRes.rows[0]) return res.status(404).json({ error: 'Missão não encontrada.' });

    const pairRes = await db.query(
      `SELECT mission_a_id, mission_b_id
       FROM mission_matches
       WHERE status = 'active' AND (mission_a_id = $1 OR mission_b_id = $1)
       LIMIT 1`,
      [req.params.missionId]
    );
    const pair = pairRes.rows[0];
    const missionIds = [Number(req.params.missionId)];
    if (pair) {
      missionIds.push(Number(pair.mission_a_id) === Number(req.params.missionId)
        ? Number(pair.mission_b_id)
        : Number(pair.mission_a_id));
    }

    const result = await db.query(
      `SELECT c.*, u.username FROM checkins c
       JOIN users u ON c.user_id = u.id
       WHERE c.mission_id = ANY($1::int[])
       ORDER BY c.created_at ASC, c.id ASC`,
      [missionIds]
    );

    // A nota é só do autor (decisão de 22/11): o parceiro vê o dia, se fez
    // e se foi dia difícil, nunca o campo note.
    const requesterId = Number(req.user.userId);
    const byUser = result.rows.reduce((acc, row) => {
      if (!acc[row.user_id]) acc[row.user_id] = { username: row.username, checkins: [] };
      const item = {
        day: row.day_number,
        completed: row.completed,
        difficult: isDifficultDay(row),
        /* Só a marca: a hora real (created_at) nunca sai para o parceiro/rival. */
        logged_late: row.logged_late === true
      };
      // A recaída (026) também é só do autor: o parceiro vê o dia registrado.
      if (Number(row.user_id) === requesterId) {
        item.note = row.note;
        item.relapse = row.relapse === true;
      }
      acc[row.user_id].checkins.push(item);
      return acc;
    }, {});

    const mission = missionRes.rows[0];
    const ctx = mission.started_at
      ? await missionDayContext(mission, req.user.userId, db, new Date(), deviceTimezoneFromRequest(req))
      : null;
    res.json({
      progress: byUser,
      day: ctx && Number.isInteger(ctx.dayNumber) ? ctx.dayNumber : null,
      local_date: ctx && ctx.localDate ? ctx.localDate : null
    });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao obter progresso.' });
  }
});

router.get('/:missionId/score', auth, async (req, res) => {
  try {
    const missionRes = await db.query(
      `SELECT m.*, u1.username AS user_name, u2.username AS partner_name
       FROM missions m
       LEFT JOIN users u1 ON m.user_id    = u1.id
       LEFT JOIN users u2 ON m.partner_id = u2.id
       WHERE m.id = $1
         AND ${missionParticipantWhere('m', '$2')}`,
      [req.params.missionId, req.user.userId]
    );

    const mission = missionRes.rows[0];
    if (!mission) return res.status(404).json({ error: 'Missão não encontrada.' });

    const pairRes = await db.query(
      `SELECT mission_a_id, mission_b_id, started_at
       FROM mission_matches
       WHERE status = 'active' AND (mission_a_id = $1 OR mission_b_id = $1)
       LIMIT 1`,
      [req.params.missionId]
    );
    const pair = pairRes.rows[0];
    const partnerMissionId = pair
      ? Number(pair.mission_a_id) === Number(mission.id)
        ? pair.mission_b_id
        : pair.mission_a_id
      : mission.id;
    const scoresRes = await db.query(
      `SELECT mission_id, user_id, COUNT(*) AS days_completed
       FROM checkins
       WHERE mission_id = ANY($1::int[]) AND completed = true
         AND ($2::timestamp IS NULL OR created_at >= $2)
       GROUP BY mission_id, user_id`,
      [[mission.id, partnerMissionId], pair?.started_at || null]
    );
    const ownScore = scoresRes.rows.find(row => Number(row.mission_id) === Number(mission.id)
      && Number(row.user_id) === Number(mission.user_id));
    const partnerMissionRes = pair
      ? await db.query('SELECT user_id FROM missions WHERE id = $1', [partnerMissionId])
      : null;
    const partnerUserId = pair ? partnerMissionRes.rows[0]?.user_id : mission.partner_id;
    const partnerScore = scoresRes.rows.find(row => Number(row.mission_id) === Number(partnerMissionId)
      && Number(row.user_id) === Number(partnerUserId));
    const scores = {
      [mission.user_id]: Number(ownScore?.days_completed || 0),
      [partnerUserId]: Number(partnerScore?.days_completed || 0)
    };

    // Calcular sequência atual (dias consecutivos a partir do dia de hoje)
    let myStreak = 0;
    let scoreDay = null;
    let scoreLocalDate = null;
    if (mission.started_at) {
      const ctx = await missionDayContext(
        mission, req.user.userId, db, new Date(), deviceTimezoneFromRequest(req)
      );
      const { dayNumber: currentDay, isMissionDay } = ctx;
      scoreDay = Number.isInteger(currentDay) ? currentDay : null;
      scoreLocalDate = ctx.localDate || null;

      const streakRes = await db.query(
        `SELECT day_number, completed, created_at,
                (to_jsonb(checkins)->>'logged_late')::boolean AS logged_late
         FROM checkins
         WHERE mission_id = $1 AND user_id = $2 AND completed = true
         ORDER BY day_number DESC`,
        [req.params.missionId, req.user.userId]
      );
      const { forMisses } = splitDoneDays(streakRes.rows, mission.started_at, ctx.zone, currentDay);
      myStreak = currentStreak(forMisses, currentDay, isMissionDay);
    }

    const points = await pairPoints(mission, pair, partnerMissionId, partnerUserId);

    res.json({
      mission_id: mission.id,
      mode: mission.mode,
      scores: {
        [mission.user_name]:    scores[mission.user_id]    || 0,
        [mission.partner_name]: scores[mission.partner_id] || 0
      },
      // Pontos do Rival (10 por dia cumprido), com as mesmas chaves de scores.
      points: {
        [mission.user_name]:    points.own,
        [mission.partner_name]: points.partner
      },
      points_per_day: POINTS_PER_DAY,
      leader: getLeader(mission, scores),
      my_streak: myStreak,
      day: scoreDay,
      local_date: scoreLocalDate
    });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao obter placar.' });
  }
});

// Pontos dos dois lados, só a partir do início do par: started_at do
// mission_matches, ou pair_started_at no Duo/Rival da mesma missão (os dois
// gravados com NOW() do banco). A comparação é feita no SQL, com o relógio
// do banco. Par sem início conhecido: zero pontos (falha fechada). Sem par
// (Solo): conta a missão inteira. Dia livre e falta não pontuam.
async function pairPoints(mission, pair, partnerMissionId, partnerUserId) {
  const paired = !!pair || (['parceiro', 'rival', 'duo'].includes(mission.mode) && mission.partner_id != null);
  const since = pair ? pair.started_at : (paired ? mission.pair_started_at : null);
  if (paired && !since) return { own: 0, partner: 0 };

  const missionIds = pair ? [Number(mission.id), Number(partnerMissionId)] : [Number(mission.id)];
  const rowsRes = await db.query(
    `SELECT mission_id, user_id, day_number, completed
     FROM checkins
     WHERE mission_id = ANY($1::int[]) AND completed = true
       AND ($2::timestamp IS NULL OR created_at >= $2::timestamp)`,
    [missionIds, since || null]
  );
  const rowsOf = (missionId, userId) => rowsRes.rows.filter(
    row => Number(row.mission_id) === Number(missionId) && sameId(row.user_id, userId)
  );

  const own = await missionDayContext(mission, mission.user_id);
  const ownPoints = rivalPoints(rowsOf(mission.id, mission.user_id), own.isMissionDay);
  if (!paired || partnerUserId == null) return { own: ownPoints, partner: 0 };

  let partnerMission = mission;
  if (pair) {
    const partnerRes = await db.query(
      "SELECT id, started_at, mission_weekdays, to_jsonb(missions) -> 'weekday_history' AS weekday_history FROM missions WHERE id = $1",
      [partnerMissionId]
    );
    partnerMission = partnerRes.rows[0] || null;
  }
  if (!partnerMission) return { own: ownPoints, partner: 0 };
  const other = await missionDayContext(partnerMission, partnerUserId);
  const partnerPoints = rivalPoints(rowsOf(partnerMission.id, partnerUserId), other.isMissionDay);
  return { own: ownPoints, partner: partnerPoints };
}

async function updateScore(mission, userId, executor) {
  const field = Number(mission.user_id) === Number(userId) ? 'user_score' : 'partner_score';
  await executor.query(`UPDATE missions SET ${field} = ${field} + 1 WHERE id = $1`, [mission.id]);
}

function checkinMessage(dayNumber, alreadyDone) {
  return alreadyDone ? `Dia ${dayNumber} já estava registado!` : `Dia ${dayNumber} registado! 🔥`;
}

// Trava a missão, calcula o dia e grava o check-in antes de soltar a trava.
// Vale para o dia comum e para o difícil. A cota difícil é por pessoa.
// Nota ao repetir o dia: sem frase nova, a nota que já existia fica (o dia
// difícil sem frase não apaga nada). Se o filtro de crise disparou
// (clearNote), a nota do dia é apagada, como no PR 12: nada de crise é
// gravado e nenhuma nota antiga volta a aparecer ao lado de um pedido de ajuda.
// Consentimento da nota (migração 007, lib/note-consent.js): sem o "sim"
// da pessoa, a nota não é gravada (NULL) e o check-in segue igual.
async function recordCheckin({ mission, userId, note, wantsDifficult, wantsRelapse = false, clearNote, now = new Date(), deviceTimezone = null, forYesterday = false }) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // Primeiro a linha da pessoa (FOR SHARE), depois a missão: a mesma
    // ordem da exclusão de conta e da retirada do consentimento (que travam
    // users antes de tudo), para não haver espera cruzada. Com a linha
    // travada, uma retirada ao mesmo tempo espera este check-in terminar
    // (e apaga a nota dele) ou termina antes (e aqui já se lê o "não").
    const keepNote = await notesAllowed(client, userId, { lock: 'share' });
    const storedNote = keepNote && !clearNote && note ? note : null;
    // Sem o "sim", a nota que já existia no dia também é apagada (achado do
    // Argos no PR 27): nenhuma nota fica guardada sem consentimento.
    // Com o "sim", sem frase nova a nota do dia fica (como antes).
    const wipeNote = clearNote === true || !keepNote;

    // Recaída (dado de saúde, Parte 5): só com o sim da tela 5-C, lido com a
    // linha da pessoa já travada (FOR SHARE acima). Sem ele: 403 calmo e nada
    // gravado; o dia pode ser registrado do jeito comum. Sem a 026: 503.
    if (wantsRelapse) {
      const consent = await healthConsentState(client, userId);
      if (!consent.available) {
        await client.query('ROLLBACK');
        return { status: 503, body: { error: RELAPSE_UNAVAILABLE_MESSAGE, code: 'relapse_unavailable' } };
      }
      if (!consent.granted) {
        await client.query('ROLLBACK');
        return { status: 403, body: { error: RELAPSE_CONSENT_MESSAGE, code: 'health_consent_required' } };
      }
    }

    // mission_weekdays via to_jsonb: devolve NULL (todos os dias) enquanto a
    // migração 004 não estiver aplicada, em vez de quebrar a consulta.
    const lockedRes = await client.query(
      `SELECT id, user_id, partner_id, status, duration_days, started_at,
              to_jsonb(missions) -> 'mission_weekdays' AS mission_weekdays,
              to_jsonb(missions) -> 'weekday_history' AS weekday_history
       FROM missions
       WHERE id = $1
       FOR UPDATE`,
      [mission.id]
    );
    const locked = lockedRes.rows[0];
    const participates = locked && (
      sameId(locked.user_id, userId) || sameId(locked.partner_id, userId)
    );
    if (!participates || await isOtherSideMission(client, locked, userId)) {
      await client.query('ROLLBACK');
      return { status: 404, body: { error: 'Missão não encontrada.' } };
    }
    if (locked.status !== 'active') {
      await client.query('ROLLBACK');
      return { status: 400, body: { error: 'Missão não está ativa.' } };
    }

    const dayCtx = await missionDayContext(locked, userId, client, now, deviceTimezone);
    const { dayNumber, isMissionDay } = dayCtx;
    if (!Number.isInteger(dayNumber) || dayNumber < 1) {
      await client.query('ROLLBACK');
      return { status: 400, body: { error: 'A missão ainda não começou.' } };
    }

    // ---------- Registrar ontem (Parte 3) ----------
    // Só ontem, uma vez, até as 12h do fuso, sem editar. Ramo separado do de
    // hoje: nunca o DO UPDATE de hoje. A nota segue as mesmas regras.
    if (forYesterday) {
      const ontem = dayNumber - 1;
      const minutos = minutosLocais(now, dayCtx.zone);
      const recusar = async (erro) => {
        await client.query('ROLLBACK');
        return { status: 400, body: { error: erro } };
      };
      if (ontem < 1) return recusar('A missão começou hoje: não há ontem para registrar.');
      if (!isMissionDay(ontem)) return recusar(FREE_DAY_CHECKIN_MESSAGE);
      if (minutos >= 12 * 60) return recusar('A janela para registrar ontem já fechou (até as 12h).');
      if (ontem > Number(locked.duration_days)) return recusar('A missão já terminou.');
      const feitoOntem = await client.query(
        `SELECT completed FROM checkins
         WHERE mission_id = $1 AND user_id = $2 AND day_number = $3
         FOR UPDATE`,
        [locked.id, userId, ontem]
      );
      if (feitoOntem.rows[0] && feitoOntem.rows[0].completed === true) {
        return recusar('O dia de ontem já foi registrado.');
      }
      let tardio;
      try {
        tardio = await client.query(
          `INSERT INTO checkins (mission_id, user_id, day_number, completed, note, is_difficult, logged_late)
           VALUES ($1, $2, $3, true, $4, false, true)
           ON CONFLICT (mission_id, user_id, day_number) DO NOTHING
           RETURNING *`,
          [locked.id, userId, ontem, storedNote]
        );
      } catch (erroColuna) {
        // Sem a migração 025: nada foi gravado, 503 calmo.
        if (erroColuna && erroColuna.code === '42703') {
          await client.query('ROLLBACK');
          return { status: 503, body: { error: 'Ainda não dá para registrar ontem. Tente mais tarde.' } };
        }
        throw erroColuna;
      }
      if (!tardio.rows[0]) return recusar('O dia de ontem já foi registrado.');
      await updateScore(locked, userId, client);
      // Moeda da data de ontem (só a data; 0 se já tinha ou sem a 030).
      const moedaOntem = await awardDayCoin(client, userId, previousDateKey(dayCtx.localDate));
      const concluiu = await checkMissionCompletion({ ...mission, ...locked }, userId, client, isMissionDay);
      await client.query('COMMIT');
      if (concluiu) {
        await clearEndedMissionContext(db, { missionId: mission.id, userId });
      }
      return {
        status: 201,
        body: {
          checkin: withDifficultFlag(tardio.rows[0]),
          day: ontem,
          local_date: dayCtx.localDate || null,
          already_done: false,
          logged_late: true,
          coins_earned: moedaOntem,
          note_saved: storedNote !== null,
          message: 'Ontem registrado. Obrigado por voltar.'
        }
      };
    }
    if (dayNumber > locked.duration_days) {
      await client.query('ROLLBACK');
      return { status: 400, body: { error: 'A missão já terminou.' } };
    }
    if (!isMissionDay(dayNumber)) {
      await client.query('ROLLBACK');
      return { status: 400, body: { error: FREE_DAY_CHECKIN_MESSAGE, free_day: true } };
    }

    if (wantsDifficult) {
      const difficultRes = await client.query(
        `SELECT day_number
         FROM checkins
         WHERE mission_id = $1 AND user_id = $2 AND is_difficult = true
         FOR UPDATE`,
        [mission.id, userId]
      );
      const decision = validateDifficultDay({
        difficultDays: difficultRes.rows.map(row => row.day_number),
        dayNumber,
        isMissionDay
      });
      if (!decision.ok) {
        await client.query('ROLLBACK');
        return { status: 400, body: { error: decision.error } };
      }
    }

    const existing = await client.query(
      `SELECT completed
       FROM checkins
       WHERE mission_id = $1 AND user_id = $2 AND day_number = $3
       FOR UPDATE`,
      [mission.id, userId, dayNumber]
    );
    const alreadyDone = existing.rows.length > 0 && existing.rows[0].completed === true;

    // Recaída (026): o mesmo registro do dia, com a marca. Só esta consulta
    // usa a coluna nova; o check-in comum continua igual e funciona sem a 026.
    let checkinRes;
    if (wantsRelapse) {
      try {
        checkinRes = await client.query(
          `INSERT INTO checkins (mission_id, user_id, day_number, completed, note, is_difficult, relapse)
           VALUES ($1, $2, $3, true, $4, false, true)
           ON CONFLICT (mission_id, user_id, day_number)
           DO UPDATE SET completed = true,
                         note = CASE WHEN $5 THEN NULL ELSE COALESCE($4, checkins.note) END,
                         relapse = true
           RETURNING *`,
          [mission.id, userId, dayNumber, storedNote, wipeNote]
        );
      } catch (erroColuna) {
        if (erroColuna && erroColuna.code === '42703') {
          await client.query('ROLLBACK');
          return { status: 503, body: { error: RELAPSE_UNAVAILABLE_MESSAGE, code: 'relapse_unavailable' } };
        }
        throw erroColuna;
      }
    } else {
      checkinRes = await client.query(
        `INSERT INTO checkins (mission_id, user_id, day_number, completed, note, is_difficult)
         VALUES ($1, $2, $3, true, $4, $5)
         ON CONFLICT (mission_id, user_id, day_number)
         DO UPDATE SET completed = true,
                       note = CASE WHEN $6 THEN NULL ELSE COALESCE($4, checkins.note) END,
                       is_difficult = checkins.is_difficult OR EXCLUDED.is_difficult
         RETURNING *`,
        [mission.id, userId, dayNumber, storedNote, wantsDifficult, wipeNote]
      );
    }

    if (!alreadyDone) {
      await updateScore(locked, userId, client);
    }
    // Moeda do dia (migração 030): 1 por pessoa por data, qualquer que seja o
    // registro (comum, difícil, «passei do limite») e a missão. Mesma
    // transação; repetir o dia não paga de novo.
    const coinsEarned = await awardDayCoin(client, userId, dayCtx.localDate);
    const completedNow = await checkMissionCompletion({ ...mission, ...locked }, userId, client, isMissionDay);
    await client.query('COMMIT');
    // Missão concluída: o contexto e o resumo do assistente saem (decisão de
    // 01/12). Depois do COMMIT e sem derrubar o check-in; se falhar, a
    // limpeza periódica pega (lib/mission-context-cleanup).
    if (completedNow) {
      await clearEndedMissionContext(db, { missionId: mission.id, userId });
    }

    return {
      status: 201,
      body: {
        checkin: withDifficultFlag(checkinRes.rows[0]),
        day: dayNumber,
        local_date: dayCtx.localDate || null,
        already_done: alreadyDone,
        relapse: checkinRes.rows[0] && checkinRes.rows[0].relapse === true,
        coins_earned: coinsEarned,
        // Para o site: a nota DESTE pedido foi guardada? (só com o "sim")
        note_saved: storedNote !== null,
        message: wantsRelapse ? RELAPSE_SAVED_MESSAGE : checkinMessage(dayNumber, alreadyDone)
      }
    };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      // A sessão pode já ter sido desfeita.
    }
    throw err;
  } finally {
    client.release();
  }
}

async function streakSummary(mission, userId, deviceTimezone = null, now = new Date()) {
  const dayCtx = await missionDayContext(mission, userId, db, now, deviceTimezone);
  const { dayNumber: todayDay, isMissionDay } = dayCtx;
  const safeToday = Number.isInteger(todayDay) ? todayDay : 0;

  const result = await db.query(
    `SELECT day_number, completed, is_difficult, created_at,
            (to_jsonb(checkins)->>'logged_late')::boolean AS logged_late,
            (to_jsonb(checkins)->>'relapse')::boolean AS relapse
     FROM checkins
     WHERE mission_id = $1 AND user_id = $2
     ORDER BY day_number ASC`,
    [mission.id, userId]
  );

  const { stored, forMisses } = splitDoneDays(
    result.rows.filter(row => row.completed === true),
    mission.started_at,
    dayCtx.zone,
    safeToday
  );
  const doneDays = stored;
  const difficultDays = result.rows
    .filter(row => isDifficultDay(row))
    .map(row => row.day_number)
    .sort((left, right) => left - right);

  const streak = currentStreak(forMisses, safeToday, isMissionDay);
  const weekdayHistory = normalizeWeekdayHistory(mission.weekday_history);

  // total fica no número de day_number (um registro, um dia na conta).
  // Brio segue a sequência: o dia coberto por created_at não é buraco.
  const { brio, consistency, recovered } = calculateBrio(
    forMisses, Math.max(safeToday, 1), streak, isMissionDay
  );
  const recovery = calculateRecoveryState(forMisses, safeToday, isMissionDay);

  return {
    streak,
    total: doneDays.size,
    today_done: doneDays.has(safeToday),
    day: Number.isInteger(todayDay) ? todayDay : null,
    local_date: dayCtx.localDate || null,
    // Para a tela: hoje é dia da missão ou dia livre (sem check-in).
    today_is_mission_day: safeToday >= 1 ? isMissionDay(safeToday) : true,
    // mission_weekdays: os dias originais. weekday_history: as trocas
    // ([{ from_day, days }], ou null); o Dia N usa a última com from_day <= N.
    mission_weekdays: normalizeStoredWeekdays(mission.mission_weekdays),
    weekday_history: weekdayHistory.length ? weekdayHistory : null,
    brio,
    consistency,
    recovered,
    ...recovery,
    difficult_days_used: difficultDays.length,
    difficult_days_remaining: Math.max(0, DIFFICULT_DAY_LIMIT - difficultDays.length),
    difficult_days: difficultDays,
    // Recaídas (026): dias registrados com a marca. Contam e não quebram a
    // sequência; a lista é só para a tela de quem pediu (rota do próprio).
    relapse_days: result.rows
      .filter(row => row.relapse === true)
      .map(row => row.day_number)
      .sort((left, right) => left - right)
  };
}

// ============================================
// CALCULAR SEQUÊNCIA REAL
// GET /api/checkins/:missionId/streak
// ============================================
router.get('/:missionId/streak', auth, async (req, res) => {
  const userId = req.user.userId;
  try {
    const missionRes = await db.query(
      `SELECT * FROM missions m
       WHERE id = $1
         AND ${missionParticipantWhere('m', '$2')}`,
      [req.params.missionId, userId]
    );
    const mission = missionRes.rows[0];
    if (!mission) return res.status(404).json({ error: 'Missão não encontrada.' });

    // Os dias da semana são do contrato: o rival não os recebe.
    const summary = await streakSummary(mission, userId, deviceTimezoneFromRequest(req));
    for (const field of ['mission_weekdays', 'weekday_history']) {
      if (!canSeeField(mission, userId, field)) delete summary[field];
    }
    res.json(summary);
  } catch (err) {
    res.status(500).json({ error: 'Erro ao calcular sequência.' });
  }
});

// Conclui quando o último dia da missão foi feito: o Dia 30, ou o dia da
// missão anterior quando o Dia 30 (e os seguintes até ele) é dia livre.
// Sem dias escolhidos, é o Dia 30, como antes. Cada pessoa usa o seu fuso.
async function checkMissionCompletion(mission, userId, db, isMissionDay = () => true) {
  const ownFinal = lastMissionDay(mission.duration_days, isMissionDay);
  const pairRes = await db.query(
    `SELECT id FROM mission_matches
     WHERE status = 'active' AND (mission_a_id = $1 OR mission_b_id = $1)
     LIMIT 1`,
    [mission.id]
  );

  if (pairRes.rows[0] || !mission.partner_id || mission.user_id === userId) {
    const result = await db.query(
      `SELECT 1 FROM checkins
       WHERE mission_id = $1 AND user_id = $2 AND day_number >= $3 AND completed = true
       LIMIT 1`,
      [mission.id, userId, ownFinal]
    );
    if (result.rows[0]) {
      await db.query(`UPDATE missions SET status = 'completed' WHERE id = $1`, [mission.id]);
      return true;
    }
    return false;
  }

  const otherId = sameId(mission.user_id, userId) ? mission.partner_id : mission.user_id;
  const other = await missionDayContext(mission, otherId, db);
  const otherFinal = lastMissionDay(mission.duration_days, other.isMissionDay);
  const result = await db.query(
    `SELECT user_id, day_number FROM checkins WHERE mission_id = $1 AND day_number >= $2 AND completed = true`,
    [mission.id, Math.min(ownFinal, otherFinal)]
  );
  const finished = (id, finalDay) => result.rows.some(
    r => sameId(r.user_id, id) && Number(r.day_number) >= finalDay
  );
  if (finished(userId, ownFinal) && finished(otherId, otherFinal)) {
    await db.query(`UPDATE missions SET status = 'completed' WHERE id = $1`, [mission.id]);
    return true;
  }
  return false;
}

function getLeader(mission, scores) {
  const u = scores[mission.user_id] || 0;
  const p = scores[mission.partner_id] || 0;
  if (u > p) return mission.user_name;
  if (p > u) return mission.partner_name;
  return 'Empate!';
}

module.exports = router;


