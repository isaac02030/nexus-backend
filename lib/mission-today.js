// ============================================
// NEXUS — "Hoje" de uma missão para uma pessoa, num lugar só
//
// O check-in, a sequência (que diz ao site se hoje é dia livre) e o Grande
// Irmão usam ESTA função. Antes, o assistente tinha a própria cópia do
// cálculo; se um dia as duas divergissem, a tela diria «dia livre» e o
// assistente mandaria cumprir a tarefa (bug do dia livre, 01/12).
// O dia é sempre o do calendário. Fuso: cabeçalho X-Timezone, senão o fuso
// gravado do lembrete, senão Europe/Lisbon. O cabeçalho não é gravado.
// ============================================

const { db } = require('./db');
const { missionDayContextFor } = require('./mission-days');

async function reminderClock(userId, executor = db) {
  const result = await executor.query(
    `SELECT to_char(reminder_time, 'HH24:MI') AS reminder_time, timezone
     FROM users
     WHERE id = $1`,
    [userId]
  );
  return result.rows[0] || {};
}

// { dayNumber, isMissionDay(dia), localDate, zone }
// deviceTimezone: fuso já validado do cabeçalho desta chamada, ou null.
async function missionDayContext(mission, userId, executor = db, now = new Date(), deviceTimezone = null) {
  const clock = await reminderClock(userId, executor);
  return missionDayContextFor(mission, clock.reminder_time, clock.timezone, now, deviceTimezone);
}

// Hoje é dia livre? Mesma regra da sequência: só quando o dia de hoje é um
// dia da missão válido (1 ou mais) e não é um dos dias escolhidos.
function isFreeDay(ctx) {
  return !!ctx && Number.isInteger(ctx.dayNumber) && ctx.dayNumber >= 1 && !ctx.isMissionDay(ctx.dayNumber);
}

module.exports = { reminderClock, missionDayContext, isFreeDay };
