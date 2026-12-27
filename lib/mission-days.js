// Dias da missão (planejamento semanal).
//
// No contrato, a pessoa escolhe os dias fixos da semana em que a missão
// acontece: de 3 a 7 por semana (1 = segunda ... 7 = domingo, como na ISO).
// Os outros são dias livres: não são falta, não são dia difícil, não têm
// lembrete e não pedem check-in. A missão continua com 30 dias corridos,
// então o "Dia N" e o fim não mudam.
// Sem escolha (NULL no banco), valem os 7 dias, como antes.
//
// Troca dos dias no meio da missão (migração 032): mission_weekdays guarda
// sempre os dias ORIGINAIS e weekday_history guarda as trocas,
// [{ from_day, days }]. O Dia N usa a última troca com from_day <= N; antes
// dela, os originais. Assim nenhum dia que passou muda. Quem olha os dias da
// missão usa missionDayChecker com o histórico, nunca só mission_weekdays.
//
// O dia da semana do Dia N vem da data local do Dia 1 no mesmo fuso do
// número do dia, mais N - 1 dias de calendário.

const {
  getLocalDateKey,
  getMissionDayNumber,
  zoneForMissionDay
} = require('./reminder-schedule');

const MIN_MISSION_WEEKDAYS = 3;
const MAX_MISSION_WEEKDAYS = 7;

const MISSION_WEEKDAYS_FORMAT_MESSAGE =
  'Escolha os dias da missão de segunda (1) a domingo (7), sem repetir.';
const MISSION_WEEKDAYS_MIN_MESSAGE =
  'Escolha pelo menos 3 dias da missão por semana.';
const FREE_DAY_CHECKIN_MESSAGE =
  'Hoje é dia livre na sua missão, não precisa de check-in. O próximo é no dia da missão.';

function isWeekday(value) {
  return Number.isInteger(value) && value >= 1 && value <= 7;
}

// Entrada do contrato. undefined ou null = todos os dias (guarda NULL).
function validateMissionWeekdays(value) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!Array.isArray(value) || !value.every(isWeekday)) {
    return { ok: false, error: MISSION_WEEKDAYS_FORMAT_MESSAGE };
  }
  const unique = new Set(value);
  if (unique.size !== value.length) {
    return { ok: false, error: MISSION_WEEKDAYS_FORMAT_MESSAGE };
  }
  if (unique.size < MIN_MISSION_WEEKDAYS || unique.size > MAX_MISSION_WEEKDAYS) {
    return { ok: false, error: MISSION_WEEKDAYS_MIN_MESSAGE };
  }
  return { ok: true, value: [...unique].sort((a, b) => a - b) };
}

// Valor lido do banco. Qualquer coisa fora da regra vale como "todos os dias":
// na dúvida, a missão se comporta como antes, e nunca some um dia da missão
// por causa de um dado estranho.
function normalizeStoredWeekdays(value) {
  if (!Array.isArray(value)) return null;
  const days = value.map(Number);
  const checked = validateMissionWeekdays(days);
  if (!checked.ok || checked.value === null || checked.value.length === 7) return null;
  return checked.value;
}

// Histórico lido do banco, em ordem: [{ from_day, days }]. days = null quer
// dizer todos os dias. Entrada fora da regra é ignorada. Sem a migração 032,
// ou sem troca: [].
function normalizeWeekdayHistory(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => entry && Number.isInteger(entry.from_day) && entry.from_day > 1
      && Array.isArray(entry.days) && validateMissionWeekdays(entry.days).ok)
    .map((entry) => ({ from_day: entry.from_day, days: normalizeStoredWeekdays(entry.days) }))
    .sort((a, b) => a.from_day - b.from_day);
}

// A missão tem (ou já teve, ou vai ter) dia livre?
function hasChosenWeekdays(mission) {
  if (!mission) return false;
  return normalizeStoredWeekdays(mission.mission_weekdays) !== null
    || normalizeWeekdayHistory(mission.weekday_history).length > 0;
}

// 'AAAA-MM-DD' -> 1 (segunda) ... 7 (domingo).
function isoWeekdayFromDateKey(dateKey) {
  const match = typeof dateKey === 'string' && dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const utc = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(utc.getTime())) return null;
  const sunday0 = utc.getUTCDay();
  return sunday0 === 0 ? 7 : sunday0;
}

// Dia da semana do Dia 1. Com fuso, a data local de started_at nesse fuso.
// Sem fuso, o dia da semana no relógio do processo (só para quem chama
// direto; o dia da missão sempre passa um fuso).
function startWeekdayFor(startedAt, zone = null) {
  const started = startedAt instanceof Date ? startedAt : new Date(startedAt);
  if (startedAt == null || Number.isNaN(started.getTime())) return null;
  if (zone) return isoWeekdayFromDateKey(getLocalDateKey(started, zone));
  const sunday0 = started.getDay();
  return sunday0 === 0 ? 7 : sunday0;
}

// Dia da semana do Dia N, sabendo o dia da semana do Dia 1.
function weekdayForDay(startWeekday, dayNumber) {
  const start = Number(startWeekday);
  const day = Number(dayNumber);
  if (!isWeekday(start) || !Number.isInteger(day)) return null;
  return (((start - 1 + day - 1) % 7) + 7) % 7 + 1;
}

// Devolve (dia) => true quando o Dia N é dia da missão.
// Sem dias escolhidos, ou sem saber o dia da semana do Dia 1, todo dia é da missão.
// weekdayHistory: as trocas (missions.weekday_history); cada dia usa os dias
// que valiam nele.
function missionDayChecker(missionWeekdays, startWeekday, weekdayHistory = null) {
  const days = normalizeStoredWeekdays(missionWeekdays);
  const history = normalizeWeekdayHistory(weekdayHistory);
  if ((!days && history.length === 0) || !isWeekday(Number(startWeekday))) return () => true;
  const asSet = (list) => (list ? new Set(list) : null);
  const original = asSet(days);
  const changes = history.map((entry) => ({ from: entry.from_day, chosen: asSet(entry.days) }));
  return (dayNumber) => {
    let chosen = original;
    for (const change of changes) {
      if (change.from <= Number(dayNumber)) chosen = change.chosen;
    }
    return !chosen || chosen.has(weekdayForDay(startWeekday, dayNumber));
  };
}

function asChecker(isMissionDay) {
  return typeof isMissionDay === 'function' ? isMissionDay : () => true;
}

// O próximo dia da missão depois de dayNumber, até durationDays, ou null.
function nextMissionDay(dayNumber, durationDays, isMissionDay) {
  const check = asChecker(isMissionDay);
  for (let day = Number(dayNumber) + 1; day <= Number(durationDays); day += 1) {
    if (check(day)) return day;
  }
  return null;
}

// Dia de hoje, sempre pelo calendário. Fuso, nesta ordem:
// 1. o que o aparelho mandou nesta chamada (já validado, ou null);
// 2. o fuso gravado do lembrete;
// 3. Europe/Lisbon.
// Quando 1 e 2 divergem, vence o aparelho: é o dia que a pessoa está vendo.
// reminderTime não entra no número do dia. timezone é o gravado (tabela users).
function missionDayContextFor(mission, reminderTime, timezone, now = new Date(), deviceTimezone = null) {
  const zone = zoneForMissionDay(deviceTimezone, timezone);
  const dayNumber = getMissionDayNumber(mission && mission.started_at, now, zone);
  const localDate = getLocalDateKey(now, zone);
  const isMissionDay = missionDayChecker(
    mission && mission.mission_weekdays,
    startWeekdayFor(mission && mission.started_at, zone),
    mission && mission.weekday_history
  );
  return { dayNumber, isMissionDay, localDate, zone };
}

// Leitura das faltas sem reescrever check-in.
// stored: só day_number com completed. É o que marca today_done e os pontos.
// forMisses: o mesmo conjunto, mais o dia do calendário de created_at quando
// esse dia já passou. O dia que a troca fez aparecer não vira falta no dia
// seguinte. created_at de hoje NÃO entra: today_done continua falso, para a
// pessoa poder gravar o número novo. Um registro não vira dois pontos.
function splitDoneDays(rows, startedAt, zone, todayDay) {
  const stored = new Set();
  const forMisses = new Set();
  const today = Number(todayDay);
  for (const row of rows || []) {
    if (!row || row.completed === false) continue;
    const storedDay = Number(row.day_number);
    if (Number.isInteger(storedDay) && storedDay >= 1) {
      stored.add(storedDay);
      forMisses.add(storedDay);
    }
    // Registro tardio (Parte 3): não «cobre» o dia pelo created_at, senão o dia
    // em que foi registrado ganhava de graça na sequência e no Brio.
    if (row.logged_late === true) continue;
    if (row.created_at == null) continue;
    const actedOn = getMissionDayNumber(startedAt, row.created_at, zone);
    if (Number.isInteger(actedOn) && actedOn >= 1 && actedOn !== today) {
      forMisses.add(actedOn);
    }
  }
  return { stored, forMisses };
}

// O dia da missão mais recente antes de dayNumber, ou 0 se não houver.
function previousMissionDay(dayNumber, isMissionDay) {
  const check = asChecker(isMissionDay);
  for (let day = Number(dayNumber) - 1; day >= 1; day -= 1) {
    if (check(day)) return day;
  }
  return 0;
}

// Quantos dias da missão existem de 1 até throughDay (inclusive).
function countMissionDays(throughDay, isMissionDay) {
  const check = asChecker(isMissionDay);
  let total = 0;
  for (let day = 1; day <= Number(throughDay); day += 1) {
    if (check(day)) total += 1;
  }
  return total;
}

// O último dia da missão até durationDays: o Dia 30, ou o dia da missão mais
// recente antes dele quando o fim cai em dia livre. Fazer esse dia conclui a
// missão (antes, só o Dia 30 concluía; num dia livre ela travaria).
function lastMissionDay(durationDays, isMissionDay) {
  const duration = Number(durationDays);
  if (!Number.isInteger(duration) || duration < 1) return duration;
  const check = asChecker(isMissionDay);
  for (let day = duration; day >= 1; day -= 1) {
    if (check(day)) return day;
  }
  return duration;
}

// Sequência atual: dias da missão concluídos, seguidos, contando de hoje
// para trás. O dia livre não soma nem quebra. Hoje ainda sem check-in
// quebra, como antes.
function currentStreak(doneDays, todayDay, isMissionDay) {
  const check = asChecker(isMissionDay);
  let streak = 0;
  for (let day = Number(todayDay); day >= 1; day -= 1) {
    if (!check(day)) continue;
    if (doneDays.has(day)) streak += 1;
    else break;
  }
  return streak;
}

module.exports = {
  MIN_MISSION_WEEKDAYS,
  MAX_MISSION_WEEKDAYS,
  MISSION_WEEKDAYS_FORMAT_MESSAGE,
  MISSION_WEEKDAYS_MIN_MESSAGE,
  FREE_DAY_CHECKIN_MESSAGE,
  validateMissionWeekdays,
  normalizeStoredWeekdays,
  normalizeWeekdayHistory,
  hasChosenWeekdays,
  isoWeekdayFromDateKey,
  startWeekdayFor,
  weekdayForDay,
  missionDayChecker,
  previousMissionDay,
  nextMissionDay,
  missionDayContextFor,
  splitDoneDays,
  countMissionDays,
  lastMissionDay,
  currentStreak
};
