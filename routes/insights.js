const express = require('express');
const { db } = require('../lib/db');
const auth = require('../middleware/auth');
const { ensureAdmin } = require('../lib/admin');
const {
  countMissionDays,
  hasChosenWeekdays,
  missionDayContextFor,
  nextMissionDay
} = require('../lib/mission-days');

const router = express.Router();
// O painel do admin ("Pulso do Nexus") recebe SÓ totais agregados: nenhuma
// linha de pessoa, nome, e-mail, título, categoria, nota ou texto sai daqui.
// Dias da missão nos insights.
// Missão sem dias escolhidos (NULL, ou a migração 004 ainda não aplicada):
// os números saem do SQL, como sempre. Com dias escolhidos, o "dia atual"
// usa o mesmo corte do check-in (routes/checkins.js: horário e fuso da
// pessoa) e os dias livres não contam como falta nem quebram a volta.

// Horário e fuso só de quem tem dias escolhidos. Sem ninguém assim, nenhuma
// consulta extra.
async function clocksFor(userIds) {
  const ids = [...new Set(userIds.map(Number).filter(Number.isInteger))];
  if (ids.length === 0) return new Map();
  const result = await db.query(
    `SELECT id, to_char(reminder_time, 'HH24:MI') AS reminder_time, timezone
     FROM users
     WHERE id = ANY($1::int[])`,
    [ids]
  );
  return new Map(result.rows.map(row => [Number(row.id), row]));
}

function dayContextFor(row, clocks, now) {
  const clock = clocks.get(Number(row.user_id)) || {};
  return missionDayContextFor(row, clock.reminder_time, clock.timezone, now);
}

// Dia atual (entre 1 e a duração, como no SQL) e dias da missão sem
// check-in desde o último feito, contando hoje. Dia livre não conta.
function progressWithWeekdays(row, clocks, now) {
  const duration = Number(row.duration_days);
  const { dayNumber, isMissionDay } = dayContextFor(row, clocks, now);
  const today = Number.isInteger(dayNumber) ? dayNumber : 1;
  const currentDay = Math.min(Math.max(today, 1), duration);
  const lastDay = Math.min(Number(row.last_checkin_day || 0), currentDay);
  const missedDays = Math.max(
    0,
    countMissionDays(currentDay, isMissionDay) - countMissionDays(lastDay, isMissionDay)
  );
  return { currentDay, missedDays };
}

// Marcos da missão (dia 3, 7 e 30). Contam pelo dia da missão (checkins.day_number),
// no mesmo critério do "dia seguinte": se o dia do marco é livre (dias escolhidos),
// vale o próximo dia da missão. Chegou = tem check-in feito nesse dia.
// Entra na conta só quem já teve tempo de chegar: o dia do marco já acabou
// (o dia de hoje da pessoa, no fuso dela, é maior que ele). Missão que dura
// menos que o marco, ou que ainda não começou, fica de fora.
const MILESTONES = [3, 7, 30];

function milestoneOutcome(row, target, clocks, now) {
  if (row.started_at == null) return null;
  const duration = Number(row.duration_days);
  if (!Number.isInteger(duration) || target > duration) return null;
  const { dayNumber, isMissionDay } = dayContextFor(row, clocks, now);
  if (!Number.isInteger(dayNumber)) return null;
  const day = isMissionDay(target) ? target : nextMissionDay(target, duration, isMissionDay);
  if (day === null || dayNumber <= day) return null;
  const done = Array.isArray(row.done_days) ? row.done_days.map(Number) : [];
  return { reached: done.includes(day) };
}

function countMilestones(rows, clocks, now) {
  const result = {};
  for (const target of MILESTONES) {
    let eligible = 0;
    let reached = 0;
    for (const row of rows) {
      const outcome = milestoneOutcome(row, target, clocks, now);
      if (!outcome) continue;
      eligible += 1;
      if (outcome.reached) reached += 1;
    }
    result[`day_${target}`] = { eligible, reached };
  }
  return result;
}

router.get('/overview', auth, async (req, res) => {
  if (!ensureAdmin(req, res)) return;

  try {
    // Totais do painel. Só contagens.
    // - registered_no_mission: contas sem nenhuma missão (como dona ou como par).
    // - waiting_match: pessoas diferentes com missão esperando par (status 'waiting').
    // - active_no_first_checkin: participações (missão + pessoa) em missão ativa
    //   sem nenhum check-in feito.
    const summaryPromise = db.query(`
      WITH mission_participants AS (
        SELECT m.id AS mission_id, m.user_id AS user_id
        FROM missions m
        UNION ALL
        SELECT m.id AS mission_id, m.partner_id AS user_id
        FROM missions m
        WHERE m.partner_id IS NOT NULL
      )
      SELECT
        (SELECT COUNT(*) FROM users) AS total_users,
        (SELECT COUNT(*) FROM users WHERE created_at >= NOW() - INTERVAL '7 days') AS new_users_7d,
        (SELECT COUNT(*) FROM mission_participants) AS total_participants,
        (SELECT COUNT(*) FROM missions WHERE status = 'waiting') AS waiting_missions,
        (SELECT COUNT(*) FROM missions WHERE status = 'active') AS active_missions,
        (SELECT COUNT(*) FROM missions WHERE status = 'completed') AS completed_missions,
        (SELECT COUNT(DISTINCT user_id) FROM checkins WHERE completed = true AND created_at::date = CURRENT_DATE) AS checked_today,
        (SELECT COUNT(*) FROM users u
          WHERE NOT EXISTS (
            SELECT 1 FROM missions m
            WHERE m.user_id = u.id OR m.partner_id = u.id
          )) AS registered_no_mission,
        (SELECT COUNT(DISTINCT m.user_id) FROM missions m WHERE m.status = 'waiting') AS waiting_match,
        (SELECT COUNT(*) FROM (
          SELECT mp.mission_id, mp.user_id
          FROM mission_participants mp
          JOIN missions m ON m.id = mp.mission_id
          LEFT JOIN checkins c
            ON c.mission_id = mp.mission_id
           AND c.user_id = mp.user_id
           AND c.completed = true
          WHERE m.status = 'active'
          GROUP BY mp.mission_id, mp.user_id
          HAVING COUNT(c.id) = 0
        ) no_first) AS active_no_first_checkin
    `);

    // Entrou e não continuou: quem tem hora de login (users.last_login_at,
    // migração 022, só vale a partir do deploy) há mais de 24 horas
    // (last_login_at < NOW() - INTERVAL '24 hours') e, depois dessa hora,
    // nenhuma missão (como dona ou como par) e nenhuma linha de check-in
    // (feito ou não). Login mais recente que 24 horas não entra nesta conta.
    // last_login_at via to_jsonb: NULL enquanto a migração 022 não existir
    // (o painel não quebra).
    const loginsPromise = db.query(`
      SELECT
        COUNT(*) FILTER (WHERE x.last_login_at IS NOT NULL) AS logins_tracked,
        MIN(x.last_login_at) AS tracking_started_at,
        COUNT(*) FILTER (
          WHERE x.last_login_at IS NOT NULL
            AND x.last_login_at < NOW() - INTERVAL '24 hours'
            AND NOT EXISTS (
              SELECT 1 FROM missions m
              WHERE (m.user_id = x.id OR m.partner_id = x.id)
                AND m.created_at > x.last_login_at
            )
            AND NOT EXISTS (
              SELECT 1 FROM checkins c
              WHERE c.user_id = x.id
                AND c.created_at > x.last_login_at
            )
        ) AS logged_in_not_continued
      FROM (
        SELECT u.id, (to_jsonb(u) ->> 'last_login_at')::timestamptz AS last_login_at
        FROM users u
      ) x
    `);

    // Quem começou (primeiro check-in) e se voltou no dia seguinte da missão.
    // Sem dias escolhidos, o dia seguinte é o Dia N + 1, como antes; com dias
    // escolhidos, é o próximo dia da missão (o dia livre no meio não quebra).
    // mission_weekdays via to_jsonb: NULL enquanto a migração 004 não existir.
    const firstCheckinsPromise = db.query(`
      WITH first_checkins AS (
        SELECT mission_id, user_id, MIN(day_number) AS first_day
        FROM checkins
        WHERE completed = true
        GROUP BY mission_id, user_id
      )
      SELECT
        f.mission_id,
        f.user_id,
        f.first_day,
        (
          SELECT MIN(c.day_number)
          FROM checkins c
          WHERE c.mission_id = f.mission_id
            AND c.user_id = f.user_id
            AND c.completed = true
            AND c.day_number > f.first_day
        ) AS next_done_day,
        m.started_at,
        m.duration_days,
        to_jsonb(m) -> 'mission_weekdays' AS mission_weekdays,
        to_jsonb(m) -> 'weekday_history' AS weekday_history
      FROM first_checkins f
      LEFT JOIN missions m ON m.id = f.mission_id
    `);

    // Participações (missão + pessoa) que já começaram, com os dias feitos.
    // Só números: nenhum texto da missão nem da pessoa.
    const milestonesPromise = db.query(`
      WITH mission_participants AS (
        SELECT
          m.id AS mission_id,
          m.user_id AS user_id,
          m.started_at,
          m.duration_days,
          to_jsonb(m) -> 'mission_weekdays' AS mission_weekdays,
          to_jsonb(m) -> 'weekday_history' AS weekday_history
        FROM missions m
        WHERE m.started_at IS NOT NULL

        UNION ALL

        SELECT
          m.id AS mission_id,
          m.partner_id AS user_id,
          m.started_at,
          m.duration_days,
          to_jsonb(m) -> 'mission_weekdays' AS mission_weekdays,
          to_jsonb(m) -> 'weekday_history' AS weekday_history
        FROM missions m
        WHERE m.partner_id IS NOT NULL
          AND m.started_at IS NOT NULL
      )
      SELECT
        mp.mission_id,
        mp.user_id,
        mp.started_at,
        mp.duration_days,
        mp.mission_weekdays,
        mp.weekday_history,
        ARRAY_REMOVE(ARRAY_AGG(DISTINCT c.day_number), NULL) AS done_days
      FROM mission_participants mp
      LEFT JOIN checkins c
        ON c.mission_id = mp.mission_id
       AND c.user_id = mp.user_id
       AND c.completed = true
      GROUP BY mp.mission_id, mp.user_id, mp.started_at, mp.duration_days, mp.mission_weekdays, mp.weekday_history
    `);

    // Sumidos no meio do ciclo: missão ativa, começou, 2 dias ou mais sem
    // registrar. A conta final sai em JS (dias livres não contam como falta).
    const inactiveParticipantsPromise = db.query(`
      WITH mission_participants AS (
        SELECT
          m.id AS mission_id,
          m.status,
          m.started_at,
          m.duration_days,
          to_jsonb(m) -> 'mission_weekdays' AS mission_weekdays,
          to_jsonb(m) -> 'weekday_history' AS weekday_history,
          m.user_id AS user_id
        FROM missions m

        UNION ALL

        SELECT
          m.id AS mission_id,
          m.status,
          m.started_at,
          m.duration_days,
          to_jsonb(m) -> 'mission_weekdays' AS mission_weekdays,
          to_jsonb(m) -> 'weekday_history' AS weekday_history,
          m.partner_id AS user_id
        FROM missions m
        WHERE m.partner_id IS NOT NULL
      ),
      participant_progress AS (
        SELECT
          mp.mission_id,
          mp.user_id,
          mp.started_at,
          mp.duration_days,
          mp.mission_weekdays,
          mp.weekday_history,
          COALESCE(MAX(c.day_number), 0) AS last_checkin_day,
          LEAST(GREATEST(((CURRENT_DATE - mp.started_at::date) + 1), 1), mp.duration_days) AS current_day
        FROM mission_participants mp
        LEFT JOIN checkins c
          ON c.mission_id = mp.mission_id
         AND c.user_id = mp.user_id
         AND c.completed = true
        WHERE mp.status = 'active'
          AND mp.started_at IS NOT NULL
        GROUP BY
          mp.mission_id, mp.user_id, mp.started_at, mp.duration_days,
          mp.mission_weekdays, mp.weekday_history
      )
      SELECT
        mission_id,
        user_id,
        started_at,
        duration_days,
        mission_weekdays,
        weekday_history,
        current_day,
        last_checkin_day,
        (current_day - last_checkin_day) AS missed_days
      FROM participant_progress
      -- Com dias escolhidos, a falta é recontada depois, sem os dias livres.
      WHERE (current_day - last_checkin_day) >= 2
         OR jsonb_typeof(mission_weekdays) = 'array'
         OR jsonb_typeof(weekday_history) = 'array'
    `);

    const [
      summaryResult,
      loginsResult,
      firstCheckinsResult,
      milestonesResult,
      inactiveParticipantsResult
    ] = await Promise.all([
      summaryPromise,
      loginsPromise,
      firstCheckinsPromise,
      milestonesPromise,
      inactiveParticipantsPromise
    ]);

    const now = new Date();
    const clocks = await clocksFor([
      ...firstCheckinsResult.rows,
      ...inactiveParticipantsResult.rows
    ].filter(hasChosenWeekdays).map(row => row.user_id).concat(
      milestonesResult.rows.map(row => row.user_id)
    ));

    const summary = summaryResult.rows[0];
    const logins = loginsResult.rows[0] || {};
    const startedCount = firstCheckinsResult.rows.length;
    const returnedCount = firstCheckinsResult.rows.filter(row => {
      const firstDay = Number(row.first_day);
      const expected = hasChosenWeekdays(row)
        ? nextMissionDay(firstDay, row.duration_days, dayContextFor(row, clocks, now).isMissionDay)
        : firstDay + 1;
      return expected !== null && row.next_done_day != null && Number(row.next_done_day) === expected;
    }).length;
    const nextDayRate = startedCount > 0 ? Math.round((returnedCount / startedCount) * 100) : 0;

    const inactiveCount = inactiveParticipantsResult.rows.filter(row => {
      let missedDays = row.missed_days;
      if (hasChosenWeekdays(row)) {
        ({ missedDays } = progressWithWeekdays(row, clocks, now));
      }
      return Number(missedDays) >= 2;
    }).length;

    // Só números e uma data agregada (a primeira hora de login gravada).
    res.json({
      summary: {
        total_users: Number(summary.total_users || 0),
        new_users_7d: Number(summary.new_users_7d || 0),
        total_participants: Number(summary.total_participants || 0),
        waiting_missions: Number(summary.waiting_missions || 0),
        active_missions: Number(summary.active_missions || 0),
        completed_missions: Number(summary.completed_missions || 0),
        checked_today: Number(summary.checked_today || 0),
        returned_next_day_rate: nextDayRate
      },
      funnel: {
        registered_no_mission: Number(summary.registered_no_mission || 0),
        waiting_match: Number(summary.waiting_match || 0),
        active_no_first_checkin: Number(summary.active_no_first_checkin || 0),
        inactive_in_cycle: inactiveCount
      },
      logins: {
        tracked: Number(logins.logins_tracked || 0),
        not_continued: Number(logins.logged_in_not_continued || 0),
        tracking_started_at: logins.tracking_started_at
          ? new Date(logins.tracking_started_at).toISOString()
          : null
      },
      milestones: countMilestones(milestonesResult.rows, clocks, now)
    });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao carregar insights.' });
  }
});

module.exports = router;
