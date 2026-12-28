// ============================================
// NEXUS — Trocar os dias da semana de uma missão que já começou (27/12)
//
// Mesma quantidade de dias, só muda quais. Vale a partir da próxima segunda
// (se hoje é segunda, a da semana seguinte), no fuso da pessoa. Aqui sai só
// a conta: quem pode e o que se grava está em routes/missions.js.
//
// O que se guarda é o NÚMERO do Dia (from_day), não a data: é ele que o resto
// do servidor compara (lib/mission-days.js).
// ============================================

const {
  missionDayContextFor,
  missionDayChecker,
  startWeekdayFor,
  weekdayForDay,
  normalizeStoredWeekdays
} = require('./mission-days');
const { canonicalTimeZone } = require('./reminder-schedule');

const HOUR_MS = 60 * 60 * 1000;

// Sem fuso gravado não dá para saber em que Dia a pessoa está. Este é o maior
// Dia possível agora, em qualquer fuso do mundo (os fusos cobrem mais de 24 h):
// uma meia-noite logo depois do início e outra a cada 24 h. A hora a mais é a
// mudança de horário. Passa do Dia real em no máximo 1 ou 2, só para adiar.
function latestPossibleDay(startedAt, now) {
  const elapsed = new Date(now).getTime() - new Date(startedAt).getTime();
  return Math.ceil((elapsed + HOUR_MS) / (24 * HOUR_MS)) + 1;
}

function addDays(dateKey, days) {
  const [year, month, day] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

// mission: started_at, duration_days e mission_weekdays (ainda sem histórico).
// newDays: já validados (de 3 a 7, em ordem, sem repetir).
// timezones: { device, own, partners: [fusos gravados, ou null] }.
// lastCheckinDay: o maior Dia já registrado na missão, de qualquer pessoa.
// Devolve { ok: true, fromDay, startsOn } ou { ok: false, code, count? }.
function planWeekdayChange({ mission, newDays, timezones = {}, lastCheckinDay = 0, now = new Date() }) {
  const current = normalizeStoredWeekdays(mission.mission_weekdays);
  if (!current) return { ok: false, code: 'no_free_days' };
  if (newDays.length !== current.length) return { ok: false, code: 'different_count', count: current.length };
  if (newDays.every((day, i) => day === current[i])) return { ok: false, code: 'same_days' };

  if (mission.started_at == null) return { ok: false, code: 'mission_not_started' };
  const context = (stored, device = null) => missionDayContextFor(mission, null, stored, now, device);
  // O fuso gravado manda, como no registro de ontem: o do pedido podia adiantar
  // a troca. Sem fuso gravado, o do pedido.
  const mine = context(timezones.own || timezones.device);
  if (!Number.isInteger(mine.dayNumber) || mine.dayNumber < 1) return { ok: false, code: 'mission_not_started' };

  const startWeekday = startWeekdayFor(mission.started_at, mine.zone);
  let fromDay = mine.dayNumber + 8 - weekdayForDay(startWeekday, mine.dayNumber);

  // Nunca um dia que já começou para alguém: nem no aparelho de quem pede (que
  // pode estar adiantado), nem para o par, nem já registrado. Quem não tem fuso
  // gravado conta pelo mais adiantado: o do pedido muda a cada pedido, então
  // sozinho não prova nada. O efeito é no máximo adiar uma semana.
  const dayOf = (stored, device) => (canonicalTimeZone(stored)
    ? context(stored, device).dayNumber
    : latestPossibleDay(mission.started_at, now));
  const started = [
    dayOf(timezones.own, timezones.device),
    ...(timezones.partners || []).map((zone) => dayOf(zone)),
    Number(lastCheckinDay) || 0
  ].filter(Number.isInteger);
  while (started.some((day) => day >= fromDay)) fromDay += 7;

  const isNewDay = missionDayChecker(newDays, startWeekday);
  let left = false;
  for (let day = fromDay; day <= Number(mission.duration_days); day += 1) left = left || isNewDay(day);
  if (!left) return { ok: false, code: 'no_days_left' };
  return { ok: true, fromDay, startsOn: addDays(mine.localDate, fromDay - mine.dayNumber) };
}

module.exports = { planWeekdayChange };
