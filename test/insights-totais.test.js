// Painel do admin («Pulso do Nexus»): o GET /api/insights/overview devolve SÓ
// totais. Banco simulado, dados inventados (nada de pessoa real).
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { newState, makeHandle } = require('./helpers/insights-db');
const { startWeekdayFor, weekdayForDay } = require('../lib/mission-days');

const state = newState();
const handle = makeHandle(state);
const admin = jwt.sign({ userId: 1 }, process.env.JWT_SECRET);
const NOW = '2026-12-05T12:00:00.000Z';

let server;
let baseUrl;

async function get(token) {
  const response = await fetch(`${baseUrl}/api/insights/overview`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {}
  });
  const raw = await response.text();
  return { status: response.status, raw, body: JSON.parse(raw) };
}

// Início ao meio-dia (UTC) de `dias` dias antes do «agora» fixo do teste.
function started(daysAgo) {
  return new Date(Date.parse(NOW) - daysAgo * 86400000).toISOString();
}

function part(extra) {
  return {
    mission_id: 1, user_id: 1, started_at: started(9), duration_days: 30,
    mission_weekdays: null, done_days: [], ...extra
  };
}

function leaves(value, path = '$') {
  if (value === null || typeof value !== 'object') return [[path, value]];
  return Object.entries(value).flatMap(([key, item]) => leaves(item, `${path}.${key}`));
}

describe('painel do admin: só totais', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async sql => handle(sql)));
    const app = express();
    app.use('/api/insights', require('../routes/insights'));
    await new Promise(resolve => {
      server = http.createServer(app).listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    mock.restoreAll();
    if (server) await new Promise(resolve => server.close(resolve));
  });

  beforeEach(() => {
    Object.assign(state, newState());
    mock.timers.reset();
  });

  test('sem login 401 e não admin 403: nenhuma consulta roda', async () => {
    const anon = await get();
    const other = await get(jwt.sign({ userId: 2 }, process.env.JWT_SECRET));
    const forged = await get(jwt.sign({ userId: 1 }, 'outro-segredo-de-teste'));
    assert.equal(anon.status, 401);
    assert.equal(other.status, 403);
    assert.equal(forged.status, 401);
    assert.equal(state.sql.length, 0);
  });

  test('admin com linhas "sujas" do banco: a resposta não tem texto de pessoa', async () => {
    // Se o SQL voltasse com colunas de texto, a rota não pode repassar.
    const suja = { username: 'Leo Exemplo', email: 'leo@exemplo.test', title: 'Ler uma página por dia',
      category: 'leitura', note: 'texto de nota inventado', is_difficult: true, mode: 'solo' };
    state.summary = { ...state.summary, ...suja };
    state.first = [{ mission_id: 1, user_id: 1, first_day: 1, next_done_day: 2, duration_days: 30, ...suja }];
    state.milestones = [part(suja)];
    state.inactive = [{ mission_id: 1, user_id: 1, started_at: started(5), duration_days: 30,
      mission_weekdays: null, current_day: 6, last_checkin_day: 1, missed_days: 5, ...suja }];
    state.logins = { logins_tracked: '1', logged_in_not_continued: '1', tracking_started_at: NOW, ...suja };

    const res = await get(admin);

    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['funnel', 'logins', 'milestones', 'summary']);
    for (const palavra of ['Leo Exemplo', 'leo@exemplo.test', 'Ler uma página', 'leitura', 'nota inventada']) {
      assert.equal(res.raw.includes(palavra), false, palavra);
    }
    for (const chave of ['blockers', 'latest_users', 'username', 'email', 'title', 'category', 'note', 'is_difficult']) {
      assert.equal(res.raw.includes(`"${chave}"`), false, chave);
    }
    // Todo valor é número; a única data é a primeira hora de login gravada.
    for (const [path, value] of leaves(res.body)) {
      if (path === '$.logins.tracking_started_at') continue;
      assert.equal(typeof value, 'number', path);
    }
  });

  test('nenhuma consulta pede nome, e-mail, título, categoria, nota, dia difícil ou senha', async () => {
    await get(admin);
    assert.ok(state.sql.length >= 5);
    for (const text of state.sql) {
      assert.doesNotMatch(text, /username|email|\btitle\b|category|\bnote\b|is_difficult|password|why_it_matters|fallback_plan|\bcontext\b|description/i, text.slice(0, 60));
      assert.doesNotMatch(text, /SELECT \*/);
    }
  });

  test('funil depois do cadastro: sem missão, esperando par, ativa sem 1º check-in e sumidos', async () => {
    state.summary = { ...state.summary, registered_no_mission: '4', waiting_match: '2', active_no_first_checkin: '3' };
    state.inactive = [
      { mission_id: 1, user_id: 1, started_at: started(5), duration_days: 30, mission_weekdays: null, current_day: 6, last_checkin_day: 3, missed_days: 3 },
      { mission_id: 2, user_id: 2, started_at: started(5), duration_days: 30, mission_weekdays: null, current_day: 6, last_checkin_day: 5, missed_days: 1 }
    ];

    const res = await get(admin);

    assert.deepEqual(res.body.funnel, {
      registered_no_mission: 4, waiting_match: 2, active_no_first_checkin: 3, inactive_in_cycle: 1
    });
  });

  test('o SQL do funil conta (sem LIMIT) e usa as regras escritas', async () => {
    await get(admin);
    const summary = state.sql.find(text => /AS total_users/.test(text));
    assert.doesNotMatch(summary, /LIMIT/);
    assert.match(summary, /AS registered_no_mission/);
    assert.match(summary, /m\.user_id = u\.id OR m\.partner_id = u\.id/);
    assert.match(summary, /COUNT\(DISTINCT m\.user_id\) FROM missions m WHERE m\.status = 'waiting'\) AS waiting_match/);
    assert.match(summary, /m\.status = 'active'/);
    assert.match(summary, /HAVING COUNT\(c\.id\) = 0/);
    for (const text of state.sql) assert.doesNotMatch(text, /\bLIMIT\b/);
  });

  test('entrou e não continuou: números vêm da conta do banco; sem migração 022 dá zero e data nula', async () => {
    state.logins = { logins_tracked: '5', logged_in_not_continued: '2', tracking_started_at: '2026-12-05T09:30:00.000Z' };
    const com = await get(admin);
    assert.deepEqual(com.body.logins, { tracked: 5, not_continued: 2, tracking_started_at: '2026-12-05T09:30:00.000Z' });

    state.logins = { logins_tracked: '0', logged_in_not_continued: '0', tracking_started_at: null };
    const sem = await get(admin);
    assert.deepEqual(sem.body.logins, { tracked: 0, not_continued: 0, tracking_started_at: null });
  });

  test('o SQL de «entrou e não continuou» segue a regra e não quebra sem a migração 022', async () => {
    await get(admin);
    const text = state.sql.find(item => /AS logged_in_not_continued/.test(item));
    // lê a coluna via to_jsonb: sem a 022 vira NULL, em vez de erro 500
    assert.match(text, /\(to_jsonb\(u\) ->> 'last_login_at'\)::timestamptz AS last_login_at/);
    assert.doesNotMatch(text, /\bu\.last_login_at\b/);
    // só quem tem hora de login
    assert.match(text, /FILTER \(WHERE x\.last_login_at IS NOT NULL\)/);
    // só login com mais de 24 horas
    assert.match(text, /x\.last_login_at < NOW\(\) - INTERVAL '24 hours'/);
    // nenhuma missão (dona ou par) criada depois da hora do login
    assert.match(text, /NOT EXISTS \( SELECT 1 FROM missions m WHERE \(m\.user_id = x\.id OR m\.partner_id = x\.id\) AND m\.created_at > x\.last_login_at \)/);
    // nenhuma linha de check-in depois da hora do login
    assert.match(text, /NOT EXISTS \( SELECT 1 FROM checkins c WHERE c\.user_id = x\.id AND c\.created_at > x\.last_login_at \)/);
  });

  describe('entrou e não continuou: só login com mais de 24 h', () => {
    const hora = (horasAtras) => new Date(Date.parse(NOW) - horasAtras * 3600000).toISOString();

    function contas(lista) {
      state.now = Date.parse(NOW);
      state.loginAccounts = lista;
    }

    test('login há menos de 24 h sem ação não conta', async () => {
      contas([{ last_login_at: hora(23), missionAfter: false, checkinAfter: false }]);
      const res = await get(admin);
      assert.deepEqual(res.body.logins, { tracked: 1, not_continued: 0, tracking_started_at: hora(23) });
    });

    test('login há mais de 24 h sem ação conta', async () => {
      contas([{ last_login_at: hora(25), missionAfter: false, checkinAfter: false }]);
      const res = await get(admin);
      assert.deepEqual(res.body.logins, { tracked: 1, not_continued: 1, tracking_started_at: hora(25) });
    });

    test('login há mais de 24 h com uma ação depois não conta', async () => {
      contas([
        { last_login_at: hora(25), missionAfter: true, checkinAfter: false },
        { last_login_at: hora(30), missionAfter: false, checkinAfter: true }
      ]);
      const res = await get(admin);
      assert.equal(res.body.logins.tracked, 2);
      assert.equal(res.body.logins.not_continued, 0);
    });
  });

  describe('dias 3, 7 e 30 (dia da missão)', () => {
    test('conta quem chegou e só entra no total quem já teve tempo', async () => {
      // «Hoje» fixo: 05/12/2026 12:00 em Lisboa (UTC+0 no inverno).
      mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW) });
      const dias = n => Array.from({ length: n }, (_, i) => i + 1);
      state.milestones = [
        // Hoje é o Dia 10: fez 1-4 e 7.
        part({ mission_id: 1, user_id: 1, done_days: [1, 2, 3, 4, 7] }),
        // Dia 10, fez só 1 e 2: o Dia 3 e o 7 já passaram e ele não chegou.
        part({ mission_id: 2, user_id: 2, done_days: [1, 2] }),
        // Hoje é o Dia 3: o Dia 3 ainda não acabou, ainda não entra.
        part({ mission_id: 3, user_id: 3, started_at: started(2), done_days: [1, 2, 3] }),
        // Dia 35 na conta do calendário: fez do 1 ao 30.
        part({ mission_id: 4, user_id: 4, started_at: started(34), done_days: dias(30) }),
        // Missão de 14 dias: o Dia 30 não existe nela.
        part({ mission_id: 5, user_id: 5, started_at: started(34), duration_days: 14, done_days: dias(7) }),
        // Ainda não começou: fica de fora.
        part({ mission_id: 6, user_id: 6, started_at: null, done_days: [] })
      ];

      const res = await get(admin);

      assert.deepEqual(res.body.milestones, {
        day_3: { eligible: 4, reached: 3 },
        day_7: { eligible: 4, reached: 3 },
        day_30: { eligible: 1, reached: 1 }
      });
    });

    test('dia livre no marco vale o próximo dia da missão (mesmo critério do dia seguinte)', async () => {
      mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW) });
      const inicio = started(9);
      const start = startWeekdayFor(inicio, 'Europe/Lisbon');
      const livre = weekdayForDay(start, 3); // o Dia 3 é livre
      const dias = [1, 2, 3, 4, 5, 6, 7].filter(d => d !== livre);
      state.milestones = [
        // O Dia 3 é livre: vale o Dia 4. Fez o 4: chegou.
        part({ mission_id: 1, user_id: 1, started_at: inicio, mission_weekdays: dias, done_days: [1, 2, 4] }),
        // Mesmo cenário, mas não fez o Dia 4: não chegou.
        part({ mission_id: 2, user_id: 2, started_at: inicio, mission_weekdays: dias, done_days: [1, 2] }),
        // Hoje é o Dia 4 (início há 3 dias): o Dia 4 ainda não acabou, fica fora.
        part({ mission_id: 3, user_id: 3, started_at: started(3), mission_weekdays: weekdaysFreeDayThree(started(3)), done_days: [1, 2] })
      ];

      const res = await get(admin);

      assert.deepEqual(res.body.milestones.day_3, { eligible: 2, reached: 1 });
      assert.equal(state.clockQueries, 1);
    });

    test('sem ninguém: tudo zero', async () => {
      const res = await get(admin);
      assert.deepEqual(res.body.milestones, {
        day_3: { eligible: 0, reached: 0 },
        day_7: { eligible: 0, reached: 0 },
        day_30: { eligible: 0, reached: 0 }
      });
    });

    test('o SQL traz só números (dias feitos) e só missões que começaram', async () => {
      await get(admin);
      const text = state.sql.find(item => /AS done_days/.test(item));
      assert.match(text, /ARRAY_REMOVE\(ARRAY_AGG\(DISTINCT c\.day_number\), NULL\) AS done_days/);
      assert.match(text, /c\.completed = true/);
      assert.equal((text.match(/started_at IS NOT NULL/g) || []).length, 2);
    });
  });
});

function weekdaysFreeDayThree(inicio) {
  const start = startWeekdayFor(inicio, 'Europe/Lisbon');
  const livre = weekdayForDay(start, 3);
  return [1, 2, 3, 4, 5, 6, 7].filter(d => d !== livre);
}
