// Decide quais lembretes estao na hora.
//
// - O horario escolhido e o lembrete principal. Ele sai sempre que a missao
//   esta ativa, mesmo se a pessoa ja fez o check-in de hoje.
// - Ha dois extras, so sem check-in de hoje (no fuso da pessoa):
//   meio-dia, alvo 13:00, e noite, alvo 20:30.
// - Os extras so existem entre 09:00 e 21:30, a pelo menos 2 horas do
//   principal e um do outro. Exatamente 2 horas ainda vale.
// - Se o alvo cai nessa zona proibida ou fora da janela, ele vai para o
//   horario permitido mais perto. Empate fica com o mais tarde.
// - Se nao sobra horario valido, esse extra nao sai.
// - Quem nao tem reminder_time continua nas janelas antigas do relogio do
//   servidor: 12:00-14:59 e 19:00-21:59, e so sem check-in.
//
// O scheduler olha a cada 15 minutos. Um slot fica devido desde o minuto
// escolhido ate 60 minutos depois, sem atravessar a meia-noite.
// Nenhum destes avisos conta no limite de chat: o resultado marca
// countsTowardChatLimit = false e o envio e so push.

const SLOT_WINDOW_MINUTES = 60;
const MINUTES_PER_DAY = 24 * 60;
const EXTRA_WINDOW_START = 9 * 60;
const EXTRA_WINDOW_END = 21 * 60 + 30;
const MIN_EXTRA_GAP_MINUTES = 2 * 60;
const MIDDAY_TARGET = 13 * 60;
const EVENING_TARGET = 20 * 60 + 30;

const REMINDER_TIME_MESSAGE = 'Informe o horário no formato HH:MM, de 00:00 a 23:59.';
const TIMEZONE_MESSAGE = 'Fuso horário inválido. Exemplo válido: America/Sao_Paulo.';
const BOTH_REQUIRED_MESSAGE = 'Informe o horário (HH:MM) e o fuso horário.';

// Último recurso do dia da missão, quando o aparelho não manda fuso válido
// e a conta também não tem fuso gravado. A maratona já usa este fuso.
const DEFAULT_MISSION_TIME_ZONE = 'Europe/Lisbon';

// Cabeçalho de cada chamada que precisa do dia. Não é gravado.
const DEVICE_TIMEZONE_HEADER = 'x-timezone';

// "Hoje" no fuso da pessoa. created_at e timestamp sem fuso: lemos o relogio
// da sessao do banco e convertemos para o fuso IANA guardado.
const CHECKED_IN_ON_LOCAL_DATE_SQL = `
  SELECT 1
  FROM checkins
  WHERE mission_id = $1
    AND user_id = $2
    AND completed = true
    AND (((created_at AT TIME ZONE current_setting('TIMEZONE')) AT TIME ZONE $3)::date) = $4::date
  LIMIT 1
`;

function canonicalTimeZone(timeZone) {
  if (typeof timeZone !== 'string') return null;
  const trimmed = timeZone.trim();
  if (!trimmed || trimmed.length > 100) return null;

  try {
    const canonical = new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).resolvedOptions().timeZone;
    if (!canonical || canonical.length > 100) return null;
    return canonical;
  } catch (err) {
    return null;
  }
}

function normalizeClock(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/);
  if (!match) return null;
  return `${match[1]}:${match[2]}`;
}

function reminderTimeIsSet(value) {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  return true;
}

function clockToMinutes(clock) {
  const [hour, minute] = clock.split(':').map(Number);
  return hour * 60 + minute;
}

function formatMinutes(total) {
  const minutes = ((total % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function isInsideExtraWindow(minutes) {
  return minutes >= EXTRA_WINDOW_START && minutes <= EXTRA_WINDOW_END;
}

function isFarEnough(minutes, blocked) {
  return blocked.every(other => Math.abs(minutes - other) >= MIN_EXTRA_GAP_MINUTES);
}

function nearestExtraMinute(target, blocked) {
  if (isInsideExtraWindow(target) && isFarEnough(target, blocked)) return target;

  const candidates = new Set([EXTRA_WINDOW_START, EXTRA_WINDOW_END]);
  for (const other of blocked) {
    candidates.add(other - MIN_EXTRA_GAP_MINUTES);
    candidates.add(other + MIN_EXTRA_GAP_MINUTES);
  }

  let best = null;
  let bestDistance = Infinity;

  for (const candidate of candidates) {
    if (!isInsideExtraWindow(candidate) || !isFarEnough(candidate, blocked)) continue;
    const distance = Math.abs(candidate - target);
    const laterTie = distance === bestDistance && candidate > best;
    if (distance < bestDistance || laterTie) {
      best = candidate;
      bestDistance = distance;
    }
  }

  return best;
}

function buildSlots(clock) {
  const chosen = clockToMinutes(clock);
  const slots = [
    { slot: 'main', minutes: chosen, onlyWithoutCheckin: false }
  ];
  const blocked = [chosen];

  const extras = [
    { slot: 'extra_midday', target: MIDDAY_TARGET },
    { slot: 'extra_evening', target: EVENING_TARGET }
  ];

  for (const extra of extras) {
    const minutes = nearestExtraMinute(extra.target, blocked);
    if (minutes == null) continue;
    slots.push({ slot: extra.slot, minutes, onlyWithoutCheckin: true });
    blocked.push(minutes);
  }

  return slots;
}

function getReminderSlots(reminderTime) {
  const clock = normalizeClock(reminderTime);
  if (!clock) return [];

  return buildSlots(clock).map(slot => ({
    slot: slot.slot,
    at: formatMinutes(slot.minutes),
    onlyWithoutCheckin: slot.onlyWithoutCheckin
  }));
}

// ============================================
// N1 (21/12): os horários vêm de uma regra, não da pessoa.
// - até 3 por dia (1 nas missões de parar/diminuir), com folga de 2 h;
// - semente estável por pessoa e dia (mesmo dia = mesmos horários);
// - silêncio entre 22h e 8h; o último slot nunca passa das 21:00;
// - âncora: o horário habitual do check-in, o horário antigo (se entre 8h e
//   22h) ou a janela do Contrato quando ela tem HH:MM legível;
// - sem âncora: janela 09:00–21:30.
// ============================================
const N1_JANELA_INICIO = 8 * 60;      // 08:00
const N1_JANELA_FIM = 21 * 60;        // 21:00 (último slot)
const N1_FOLGA_MIN = 120;

function n1Semente(userId, dateKey) {
  const texto = String(userId || 0) + '|' + String(dateKey || '');
  let h = 2166136261;
  for (let i = 0; i < texto.length; i += 1) {
    h ^= texto.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function n1AncoraMinutos({ horarioAntigo, horarioHabitual, janelaDoContrato }) {
  const candidatos = [horarioHabitual, horarioAntigo];
  for (const c of candidatos) {
    if (typeof c !== 'string' || !c.trim()) continue;
    const n = clockToMinutes(c);
    if (n != null && n >= N1_JANELA_INICIO && n <= 21 * 60) return n;
  }
  if (typeof janelaDoContrato === 'string') {
    const achado = janelaDoContrato.match(/([01]\d|2[0-3]):([0-5]\d)/);
    if (achado) {
      const n = Number(achado[1]) * 60 + Number(achado[2]);
      if (n >= N1_JANELA_INICIO && n <= 21 * 60) return n;
    }
  }
  return 9 * 60;
}

// N1: quantos avisos hoje. 7 dias sem abrir: uma mensagem de volta e depois
// silêncio. 3 dias: 1 por dia. Missão de parar/diminuir: 1 por dia sempre.
function ruleReminderCount({ diasSemAbrir = 0, direcao = '' } = {}) {
  const dias = Number(diasSemAbrir) || 0;
  if (dias >= 7) return { volta: true, quantos: 0 };
  if (dias >= 3) return { volta: false, quantos: 1 };
  return { volta: false, quantos: String(direcao).toLowerCase() === 'menos' ? 1 : 3 };
}

function buildSlotsByRule({ userId, dateKey, quantos = 3, horarioAntigo = '', horarioHabitual = '', janelaDoContrato = '' } = {}) {
  const teto = quantos === 1 ? 1 : 3;
  const semente = n1Semente(userId, dateKey);
  const ancora = n1AncoraMinutos({ horarioAntigo, horarioHabitual, janelaDoContrato });
  const slots = [];
  const usados = [];
  const cabe = (n) => n >= N1_JANELA_INICIO && n <= N1_JANELA_FIM && usados.every((u) => Math.abs(u - n) >= N1_FOLGA_MIN);
  if (cabe(ancora)) {
    slots.push(ancora);
    usados.push(ancora);
  }
  let volta = 0;
  while (slots.length < teto && volta < 40) {
    volta += 1;
    const espalhar = Math.floor(((semente + volta * 7919) % 1000) / 1000 * (N1_JANELA_FIM - N1_JANELA_INICIO));
    const n = N1_JANELA_INICIO + Math.round(espalhar / 15) * 15;
    if (cabe(n)) {
      slots.push(n);
      usados.push(n);
    }
  }
  // O 1.º slot é a âncora (main); os extras vêm depois, sempre com folga.
  return slots.map((minutes, i) => ({ slot: i === 0 ? 'main' : 'extra_' + i, at: formatMinutes(minutes), minutes }));
}

function toInstant(now) {
  const instant = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(instant.getTime())) return null;
  return instant;
}

function getZonedParts(instant, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });

  const parts = {};
  for (const part of formatter.formatToParts(instant)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }

  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;

  const year = String(parts.year).padStart(4, '0');
  const month = String(parts.month).padStart(2, '0');
  const day = String(parts.day).padStart(2, '0');

  return {
    hour,
    minute: Number(parts.minute),
    dateKey: `${year}-${month}-${day}`
  };
}

function getLocalDateKey(now, timeZone) {
  const zone = canonicalTimeZone(timeZone);
  const instant = toInstant(now);
  if (!zone || !instant) return null;
  return getZonedParts(instant, zone).dateKey;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function calendarDaysBetween(startKey, endKey) {
  const [startYear, startMonth, startDay] = startKey.split('-').map(Number);
  const [endYear, endMonth, endDay] = endKey.split('-').map(Number);
  const startUtc = Date.UTC(startYear, startMonth - 1, startDay);
  const endUtc = Date.UTC(endYear, endMonth - 1, endDay);
  return Math.round((endUtc - startUtc) / MS_PER_DAY);
}

// Dia 1 e a data local de started_at no fuso informado. O fim da missao
// e a meia-noite seguinte ao ultimo dia nesse mesmo fuso.
function getMissionDayNumber(startedAt, now, timeZone) {
  const started = toInstant(startedAt);
  const instant = toInstant(now);
  if (!started || !instant || instant.getTime() < started.getTime()) return 0;

  const startKey = getLocalDateKey(started, timeZone);
  const todayKey = getLocalDateKey(instant, timeZone);
  if (!startKey || !todayKey) return null;
  return calendarDaysBetween(startKey, todayKey) + 1;
}

// Quem nao escolheu horario continua no calculo antigo, em periodos de 24h
// no relogio do servidor. A hora do aviso legado tambem usa esse relogio.
function getLegacyMissionDayNumber(startedAt, now) {
  const started = toInstant(startedAt);
  const instant = toInstant(now);
  if (!started || !instant) return null;
  return Math.floor((instant.getTime() - started.getTime()) / MS_PER_DAY) + 1;
}

function isMissionDayOpen(dayNumber, durationDays) {
  const duration = Number(durationDays);
  return Number.isInteger(dayNumber)
    && dayNumber >= 1
    && Number.isInteger(duration)
    && dayNumber <= duration;
}

// Fuso do dia da missão. O aparelho desta chamada vence o fuso gravado:
// é o calendário que a pessoa está vendo agora. Fuso inválido é descartado.
// Sem os dois, fica Europe/Lisbon. Nada aqui é gravado no banco.
function zoneForMissionDay(deviceTimezone, storedTimezone) {
  return canonicalTimeZone(deviceTimezone)
    || canonicalTimeZone(storedTimezone)
    || DEFAULT_MISSION_TIME_ZONE;
}

function deviceTimezoneFromRequest(req) {
  if (!req || typeof req.get !== 'function') return null;
  return canonicalTimeZone(req.get(DEVICE_TIMEZONE_HEADER));
}

function resolveReminderSettings(reminderTime, timezone) {
  const zona = canonicalTimeZone(timezone);
  if (!reminderTimeIsSet(reminderTime)) {
    // N1 (21/12): fuso sem horário vai ao modo da regra, não ao legado.
    return zona ? { mode: 'regra', zone: zona } : { mode: 'legacy' };
  }

  const clock = normalizeClock(typeof reminderTime === 'string' ? reminderTime : String(reminderTime));
  const zone = zona;
  if (!clock || !zone) return { mode: 'invalid' };

  return { mode: 'chosen', clock, zone };
}

function getLegacyReminderKind(instant, missedYesterday) {
  const hour = instant.getHours();

  if (hour >= 12 && hour < 15) {
    return missedYesterday ? 'midday_recovery' : 'midday_nudge';
  }

  if (hour >= 19 && hour < 22) {
    return missedYesterday ? 'evening_recovery' : 'evening_nudge';
  }

  return null;
}

function isInSlotWindow(currentMinutes, slotMinutes) {
  const end = Math.min(slotMinutes + SLOT_WINDOW_MINUTES, MINUTES_PER_DAY);
  return currentMinutes >= slotMinutes && currentMinutes < end;
}

function reminderResult(fields) {
  return {
    slot: fields.slot,
    at: fields.at,
    localDate: fields.localDate,
    legacy: fields.legacy,
    countsTowardChatLimit: false
  };
}

function getDueReminders({
  now,
  reminderTime = null,
  timezone = null,
  hasActiveMission = false,
  checkedInToday = false,
  missedYesterday = false,
  alreadySent = []
} = {}) {
  if (hasActiveMission !== true) return [];

  const instant = toInstant(now);
  if (!instant) return [];

  const sent = new Set(Array.isArray(alreadySent) ? alreadySent : []);
  const settings = resolveReminderSettings(reminderTime, timezone);
  if (settings.mode === 'invalid') return [];

  if (settings.mode === 'legacy') {
    if (checkedInToday === true) return [];
    const kind = getLegacyReminderKind(instant, missedYesterday);
    if (!kind || sent.has(kind)) return [];
    return [reminderResult({ slot: kind, at: null, localDate: null, legacy: true })];
  }

  const zoned = getZonedParts(instant, settings.zone);
  const currentMinutes = zoned.hour * 60 + zoned.minute;
  const due = [];

  for (const slot of buildSlots(settings.clock)) {
    if (sent.has(slot.slot)) continue;
    if (slot.onlyWithoutCheckin && checkedInToday === true) continue;
    if (!isInSlotWindow(currentMinutes, slot.minutes)) continue;

    due.push(reminderResult({
      slot: slot.slot,
      at: formatMinutes(slot.minutes),
      localDate: zoned.dateKey,
      legacy: false
    }));
  }

  due.sort((a, b) => a.at.localeCompare(b.at) || a.slot.localeCompare(b.slot));
  return due;
}

function validateReminderPayload(body) {
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const timeRaw = typeof source.reminder_time === 'string' ? source.reminder_time.trim() : '';
  const zoneRaw = typeof source.timezone === 'string' ? source.timezone.trim() : '';

  if (!timeRaw && !zoneRaw) {
    return { ok: false, error: BOTH_REQUIRED_MESSAGE };
  }

  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(timeRaw)) {
    return { ok: false, error: REMINDER_TIME_MESSAGE };
  }

  const zone = canonicalTimeZone(zoneRaw);
  if (!zone) {
    return { ok: false, error: TIMEZONE_MESSAGE };
  }

  return {
    ok: true,
    value: {
      reminder_time: timeRaw,
      timezone: zone
    }
  };
}

module.exports = {
  SLOT_WINDOW_MINUTES,
  REMINDER_TIME_MESSAGE,
  TIMEZONE_MESSAGE,
  BOTH_REQUIRED_MESSAGE,
  DEFAULT_MISSION_TIME_ZONE,
  DEVICE_TIMEZONE_HEADER,
  canonicalTimeZone,
  zoneForMissionDay,
  deviceTimezoneFromRequest,
  CHECKED_IN_ON_LOCAL_DATE_SQL,
  validateReminderPayload,
  getReminderSlots,
  buildSlotsByRule,
  ruleReminderCount,
  getZonedParts,
  isInSlotWindow,
  MS_PER_DAY,
  getLocalDateKey,
  getMissionDayNumber,
  getLegacyMissionDayNumber,
  isMissionDayOpen,
  resolveReminderSettings,
  getDueReminders
};
