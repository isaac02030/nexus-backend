// Banco simulado para o limite de 3 missões ativas (lib/mission-limit.js):
// a trava da pessoa e a contagem das missões ativas dela. Nada de banco real.
const LOCK_RE = /^SELECT id FROM users WHERE id = \$1 FOR UPDATE$/;
const COUNT_RE = /^SELECT COUNT\(\*\)::int AS total FROM missions WHERE user_id = \$1 AND status IN \('active', 'waiting'\)$/;

// countFor(userId) -> número de missões ativas da pessoa.
function answerMissionLimit(sql, params, countFor = () => 0) {
  const text = String(sql).replace(/\s+/g, ' ').trim();
  if (LOCK_RE.test(text)) return { rows: [{ id: Number(params[0]) }] };
  if (COUNT_RE.test(text)) return { rows: [{ total: Number(countFor(Number(params[0]))) || 0 }] };
  return undefined;
}

module.exports = { answerMissionLimit, COUNT_RE };
