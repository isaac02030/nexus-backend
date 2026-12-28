// ============================================
// NEXUS — Participar da comunidade por mérito (decisão de 30/11, item 2)
//
// Olhar é livre (conta 18+). PARTICIPAR (entrar como membro, postar,
// comentar, apoiar e entrar ou criar na Maratona) pede 7 dias cumpridos
// numa missão da ÁREA da comunidade (Mente, Corpo ou Rotina).
//
// Como conta (palavras do dono: «7 dias cumpridos numa missão daquela área»):
// - POR MISSÃO, sem somar missões: vale o maior número de dias cumpridos
//   numa única missão da área. Duas missões com 4 dias cada = 4.
// - Qualquer status (ativa, concluída, abandonada, pausada): o que foi
//   cumprido continua valendo.
// - Só missões pessoais (tabela missions) da pessoa: dona ou parceira do Duo
//   de verdade (lib/mission-participation). A missão do rival não conta. A
//   Maratona (community_missions) não conta. Missão sem área não conta.
// - Dia cumprido = check-in da própria pessoa com completed = true. O dia
//   difícil grava completed = true, então conta. O dia livre não conta: o
//   check-in recusa dia livre e, por garantia, aqui só contam dias da missão
//   (mesmo cálculo de dia da semana do check-in, lib/mission-days), entre o
//   Dia 1 e o último dia da missão.
// - Calculado na leitura, dos check-ins: sem migração e sem número guardado.
//
// Quem já era membro antes desta regra continua membro (nada é apagado):
// lê tudo, mas para postar, comentar, apoiar ou entrar na Maratona a trava
// vale igual.
// ============================================

const { db } = require('./db');
const { ownOrDuoMissionSql } = require('./mission-participation');
const { missionDayContextFor } = require('./mission-days');
const { reminderClock } = require('./mission-today');
const { isValidArea, areaLabel } = require('./community-access');
const { SUSPENDED_USER_SQL } = require('./suspension');

const PARTICIPATION_DAYS = 7;

// Denunciar também pede os 7 dias? Não (decisão de 01/12, «Sim nas 3»):
// denúncia aberta a toda conta 18+. A de quem ainda não participa não
// esconde sozinha (countingReportRows). Se um dia
// precisar travar, trocar para true.
const REPORT_NEEDS_PARTICIPATION = false;

// Frases aprovadas pelo dono do projeto (01/12, spec
// visual/spec-varias-missoes-e-merito.md). Ficam só aqui.
// daysDone = 0 e nenhuma missão da área: «comece uma missão».
function participationLockedMessage(area, daysLeft, hasMission = true) {
  const label = areaLabel(area);
  if (!hasMission) return `Para participar, comece uma missão de ${label} e cumpra ${PARTICIPATION_DAYS} dias.`;
  const falta = daysLeft === 1 ? 'Falta 1.' : `Faltam ${daysLeft}.`;
  return `Para participar, cumpra ${PARTICIPATION_DAYS} dias numa missão de ${label}. ${falta}`;
}

const COMMUNITY_WITHOUT_AREA_MESSAGE = 'Esta comunidade ainda não está aberta para participar.';

// Dias cumpridos que contam numa missão: dias distintos, de 1 até
// duration_days, que são dias da missão.
function missionDaysDone(mission, clock, now = new Date(), deviceTimezone = null) {
  const raw = Array.isArray(mission.done_days) ? mission.done_days : [];
  const duration = Number(mission.duration_days);
  const { isMissionDay } = missionDayContextFor(mission, clock?.reminder_time, clock?.timezone, now, deviceTimezone);
  const days = new Set();
  for (const value of raw) {
    const day = Number(value);
    if (!Number.isInteger(day) || day < 1) continue;
    if (Number.isInteger(duration) && duration > 0 && day > duration) continue;
    if (!isMissionDay(day)) continue;
    days.add(day);
  }
  return days.size;
}

// { daysDone, missions }: o maior número de dias cumpridos numa missão da
// área (0 se não houver) e quantas missões da área a pessoa tem.
async function areaProgress(userId, area, executor = db, now = new Date(), deviceTimezone = null) {
  if (!isValidArea(area)) return { daysDone: 0, missions: 0 };
  const missions = await executor.query(
    `SELECT m.id, m.started_at, m.duration_days, m.mission_weekdays,
            to_jsonb(m) -> 'weekday_history' AS weekday_history,
            ARRAY(
              SELECT DISTINCT ch.day_number FROM checkins ch
              WHERE ch.mission_id = m.id AND ch.user_id = $1 AND ch.completed = true
            ) AS done_days
     FROM missions m
     WHERE ${ownOrDuoMissionSql('$1', 'm')}
       AND m.area = $2`,
    [userId, area]
  );
  if (!missions.rows.length) return { daysDone: 0, missions: 0 };
  const clock = await reminderClock(userId, executor);
  let best = 0;
  for (const mission of missions.rows) {
    best = Math.max(best, missionDaysDone(mission, clock, now, deviceTimezone));
  }
  return { daysDone: best, missions: missions.rows.length };
}

// O maior número de dias cumpridos numa missão da área (0 se não houver).
async function areaDaysDone(userId, area, executor = db, now = new Date(), deviceTimezone = null) {
  return (await areaProgress(userId, area, executor, now, deviceTimezone)).daysDone;
}

// O resumo para o site: { allowed, days_done, days_needed, days_left, area,
// has_mission }. has_mission: a pessoa tem alguma missão da área (a tela
// escolhe entre «Faltam n.» e «comece uma missão»).
function participationFor(daysDone, area, hasMission = (Number(daysDone) || 0) > 0) {
  const done = Math.max(0, Number(daysDone) || 0);
  if (!isValidArea(area)) {
    return { allowed: false, days_done: 0, days_needed: PARTICIPATION_DAYS, days_left: PARTICIPATION_DAYS, area: null, has_mission: false };
  }
  const left = Math.max(0, PARTICIPATION_DAYS - done);
  return { allowed: left === 0, days_done: done, days_needed: PARTICIPATION_DAYS, days_left: left, area, has_mission: !!hasMission };
}

async function participationOf(userId, area, executor = db, now = new Date(), deviceTimezone = null) {
  if (!isValidArea(area)) return participationFor(0, null);
  const progress = await areaProgress(userId, area, executor, now, deviceTimezone);
  return participationFor(progress.daysDone, area, progress.missions > 0);
}

// Corpo da recusa (403). error e message levam o mesmo texto calmo.
function participationLockedBody(participation) {
  if (!participation || !isValidArea(participation.area)) {
    return {
      error: COMMUNITY_WITHOUT_AREA_MESSAGE,
      message: COMMUNITY_WITHOUT_AREA_MESSAGE,
      code: 'community_without_area',
      locked: true
    };
  }
  const message = participationLockedMessage(participation.area, participation.days_left, participation.has_mission !== false);
  return {
    error: message,
    message,
    code: 'participation_locked',
    locked: true,
    area: participation.area,
    days_done: participation.days_done,
    days_needed: PARTICIPATION_DAYS,
    days_left: participation.days_left,
    has_mission: participation.has_mission !== false
  };
}

// Denúncias que contam para ESCONDER (decisão de 01/12, «Sim nas 3»): só as
// de quem participa da área (7 dias cumpridos). A de quem ainda não participa
// fica gravada e vai para a fila do admin, mas não esconde sozinha (nem pelo
// «perigoso») e não entra nas 3 pessoas. A conta é feita na hora de contar.
// Comunidade sem área (antiga): todas contam, como antes.
// rows: [{ reporter_id, reason, fast_track, total }]; known: Map id -> bool.
async function countingReportRows(rows, community, executor, known) {
  const cache = new Map(known);
  const counted = [];
  for (const row of rows) {
    const id = Number(row.reporter_id);
    if (!cache.has(id)) cache.set(id, await reporterParticipates(id, community, executor));
    if (cache.get(id)) counted.push(row);
  }
  return counted;
}

// A denúncia de conta suspensa também só vai para a fila: não esconde sozinha
// nem usa a cota do «perigoso». Vale para post, comentário, comunidade e maratona.
// Quem denuncia participa da área? (comunidade sem área: sim, como antes).
async function reporterParticipates(userId, community, executor) {
  if ((await executor.query(SUSPENDED_USER_SQL, [Number(userId)])).rows[0]?.suspended === true) return false;
  if (!isValidArea(community.area)) return true;
  return (await participationOf(userId, community.area, executor)).allowed;
}

module.exports = {
  countingReportRows,
  reporterParticipates,
  PARTICIPATION_DAYS,
  REPORT_NEEDS_PARTICIPATION,
  COMMUNITY_WITHOUT_AREA_MESSAGE,
  participationLockedMessage,
  missionDaysDone,
  areaProgress,
  areaDaysDone,
  participationFor,
  participationOf,
  participationLockedBody
};
