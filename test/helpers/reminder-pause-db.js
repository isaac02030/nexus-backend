// Ajuda dos testes: a pausa de 24 h dos avisos (lib/reminder-pause.js,
// PR 86). Quando o filtro de crise dispara, a rota grava a pausa ANTES de
// responder. É a única consulta permitida com crise: só o id da pessoa e as
// horas, nunca o texto nem o motivo. Os testes antigos que exigem «nenhuma
// consulta com crise» separam esta consulta com `isPauseSql` e conferem os
// parâmetros com `assertPauseOnly`.
const assert = require('node:assert/strict');

const PAUSE_SQL = /^\s*UPDATE users SET reminders_paused_until = GREATEST\(coalesce\(reminders_paused_until, now\(\)\), now\(\) \+ make_interval\(hours => \$2\)\)\s+WHERE id = \$1\s*$/;

function isPauseSql(sql) {
  return PAUSE_SQL.test(String(sql));
}

// Cada pausa gravada tem só [id da pessoa, 24].
function assertPauseOnly(pauses, userId, { times = 1 } = {}) {
  assert.equal(pauses.length, times, `pausa gravada ${pauses.length} vez(es), esperado ${times}`);
  for (const params of pauses) assert.deepEqual(params, [userId, 24]);
}

module.exports = { PAUSE_SQL, isPauseSql, assertPauseOnly };
