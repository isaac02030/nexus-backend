// Banco simulado para a regra «participar pede 7 dias cumpridos numa missão
// da área» (lib/community-participation.js). Responde às duas consultas da
// regra: as missões da área (com os dias cumpridos) e o relógio da pessoa.
// Nada de banco real, nenhum dado pessoal.

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

const MISSIONS_RE = /^SELECT m\.id, m\.started_at, m\.duration_days, m\.mission_weekdays, to_jsonb\(m\) -> 'weekday_history' AS weekday_history, ARRAY\( SELECT DISTINCT ch\.day_number FROM checkins ch WHERE ch\.mission_id = m\.id AND ch\.user_id = \$1 AND ch\.completed = true \) AS done_days FROM missions m WHERE .* AND m\.area = \$2$/;
const CLOCK_RE = /^SELECT to_char\(reminder_time, 'HH24:MI'\) AS reminder_time, timezone FROM users WHERE id = \$1$/;

function isParticipationMissionsQuery(sql) {
  return MISSIONS_RE.test(normalize(sql));
}

// Uma missão simulada (todo dia é dia da missão) com os dias 1..n cumpridos,
// ou com a lista de dias dada.
function fakeMission(id, days, extra = {}) {
  const done = Array.isArray(days) ? days : Array.from({ length: Number(days) || 0 }, (_, i) => i + 1);
  return {
    id,
    started_at: null,
    duration_days: 30,
    mission_weekdays: null,
    done_days: done,
    ...extra
  };
}

// missionsFor(userId, area) -> lista de missões simuladas.
// Devolve { rows } se a consulta é da regra, ou undefined.
function answerParticipation(sql, params, missionsFor, clock = {}) {
  const text = normalize(sql);
  if (MISSIONS_RE.test(text)) {
    return { rows: missionsFor(Number(params[0]), params[1]) || [] };
  }
  if (CLOCK_RE.test(text)) return { rows: [clock] };
  return undefined;
}

// Compatível com os testes antigos (lista de áreas de missões ativas por
// pessoa): cada área da lista vira uma missão com 7 dias cumpridos.
function missionsFromAreas(areasMap) {
  return (userId, area) => {
    const list = areasMap.get(Number(userId)) || [];
    return list.filter((a) => a === area).map((_, i) => fakeMission(900 + i, 7));
  };
}

module.exports = {
  normalize,
  isParticipationMissionsQuery,
  fakeMission,
  answerParticipation,
  missionsFromAreas
};
