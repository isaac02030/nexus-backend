// Banco simulado do painel do admin (routes/insights.js): as linhas que o SQL
// devolveria são montadas no teste; o teste confere o que a rota faz com elas.
// Só dados inventados.
const DAY = 24 * 60 * 60 * 1000;

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function newState() {
  return {
    summary: {
      total_users: '3', new_users_7d: '1', total_participants: '3', waiting_missions: '0',
      active_missions: '3', completed_missions: '0', checked_today: '1',
      registered_no_mission: '0', waiting_match: '0', active_no_first_checkin: '0'
    },
    logins: { logins_tracked: '0', logged_in_not_continued: '0', tracking_started_at: null },
    first: [],
    milestones: [],
    inactive: [],
    clockQueries: 0,
    sql: [],
    loginAccounts: null,
    now: null
  };
}

// Aplica à lista do teste só os filtros que o SQL da rota realmente traz.
// Se a rota perder a regra das 24 horas, o caso «login recente sem ação»
// passa a contar e o teste falha.
function aggregateLogins(accounts, sql, now) {
  const withLogin = accounts.filter(row => row.last_login_at);
  let notContinued = withLogin;
  if (/last_login_at < NOW\(\) - INTERVAL '24 hours'/.test(sql)) {
    const cutoff = new Date(now - DAY);
    notContinued = notContinued.filter(row => new Date(row.last_login_at) < cutoff);
  }
  if (/NOT EXISTS \( SELECT 1 FROM missions m/.test(sql)) {
    notContinued = notContinued.filter(row => !row.missionAfter);
  }
  if (/NOT EXISTS \( SELECT 1 FROM checkins c/.test(sql)) {
    notContinued = notContinued.filter(row => !row.checkinAfter);
  }
  const times = withLogin.map(row => row.last_login_at).sort();
  return {
    logins_tracked: String(withLogin.length),
    logged_in_not_continued: String(notContinued.length),
    tracking_started_at: times[0] || null
  };
}

function makeHandle(state) {
  return function handle(sql) {
    const text = normalize(sql);
    state.sql.push(text);
    if (/AS total_users/.test(text)) return { rows: [{ ...state.summary }] };
    if (/AS logged_in_not_continued/.test(text)) {
      if (Array.isArray(state.loginAccounts)) {
        const now = state.now != null ? state.now : Date.now();
        return { rows: [aggregateLogins(state.loginAccounts, text, now)] };
      }
      return { rows: [{ ...state.logins }] };
    }
    if (/AS next_done_day/.test(text)) return { rows: state.first.map(r => ({ ...r })) };
    if (/AS done_days/.test(text)) return { rows: state.milestones.map(r => ({ ...r })) };
    if (/AS missed_days/.test(text)) return { rows: state.inactive.map(r => ({ ...r })) };
    if (/id = ANY/.test(text)) {
      state.clockQueries += 1;
      return { rows: [] };
    }
    throw new Error(`SQL inesperada no teste: ${text}`);
  };
}

function startedForLegacyDay(dayNumber) {
  return new Date(Date.now() - (dayNumber - 1) * DAY - 60 * 1000).toISOString();
}

module.exports = { DAY, normalize, newState, makeHandle, startedForLegacyDay, aggregateLogins };
