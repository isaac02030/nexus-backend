// Consentimento para dado de saúde da missão de parar (Parte 5, 18/12;
// migração 026 só escrita). Dar, retirar (apaga o plano e as marcas), o que
// sai com a conta, o que NUNCA vai ao Grande Irmão e o que nunca vai ao log.
// Banco simulado; nada de banco real; nenhuma IA chamada.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const usersRouter = require('../routes/users');
const missionsRouter = require('../routes/missions');
const checkinsRouter = require('../routes/checkins');
const assistant = require('../routes/assistant');
const { buildDuoMissionContext } = require('../routes/assistant-duo');
const { ACCOUNT_DELETION_STEPS } = require('../lib/account-deletion');
const { errorHandler } = require('../lib/error-handler');
const { HEALTH_CONSENT_VERSION } = require('../lib/health-consent');

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

const PLANO = 'plano-de-teste-xyzzy';
const state = { queries: [], semColuna: false, decidido: null, versao: null, explodir: false, planos: 2, marcas: 3 };

function handle(sql, params = []) {
  const text = normalize(sql);
  state.queries.push({ text, params });
  if (state.explodir && !/^(BEGIN|ROLLBACK|COMMIT)/.test(text)) {
    // Pior caso: um erro cuja mensagem traz o texto do pedido.
    throw new Error('falhou com ' + params.map(String).join(' '));
  }
  if (/^SELECT \(to_jsonb\(users\) \? 'health_consent_at'\)/.test(text)) {
    return { rows: [{ has_column: !state.semColuna, decided_at: state.decidido, version: state.versao }] };
  }
  if (/^UPDATE users SET health_consent_at = NOW\(\)/.test(text)) {
    if (state.semColuna) throw Object.assign(new Error('coluna'), { code: '42703' });
    state.decidido = '2026-12-18T09:00:00.000Z';
    state.versao = params[1];
    return { rows: [{ decided_at: state.decidido, version: state.versao }] };
  }
  if (/^UPDATE users SET health_consent_at = NULL/.test(text)) {
    if (state.semColuna) throw Object.assign(new Error('coluna'), { code: '42703' });
    state.decidido = null;
    state.versao = null;
    return { rows: [{ decided_at: null, version: null }] };
  }
  if (/^UPDATE missions SET urge_plan = NULL/.test(text)) return { rows: [], rowCount: state.planos };
  if (/^UPDATE checkins SET relapse = FALSE/.test(text)) return { rows: [], rowCount: state.marcas };
  if (/FROM users/i.test(text)) return { rows: [{ reminder_time: '08:00', timezone: 'Europe/Lisbon' }] };
  return { rows: [] };
}

const app = express();
app.use(express.json());
app.use('/api/users', usersRouter);
app.use('/api/missions', missionsRouter);
app.use('/api/checkins', checkinsRouter);
app.use(errorHandler);
let server;
let baseUrl;
const token = (id) => jwt.sign({ userId: id }, process.env.JWT_SECRET);

async function chamar(metodo, caminho, corpo, { user = 1, semLogin = false } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (!semLogin) headers.Authorization = `Bearer ${token(user)}`;
  const r = await fetch(baseUrl + caminho, { method: metodo, headers, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
  const texto = await r.text();
  return { status: r.status, body: texto ? JSON.parse(texto) : {} };
}

describe('consentimento de saúde (missão de parar)', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    Object.assign(state, { queries: [], semColuna: false, decidido: null, versao: null, explodir: false, planos: 2, marcas: 3 });
  });

  test('GET: sem resposta é null; depois do sim, a data e a versão', async () => {
    const antes = await chamar('GET', '/api/users/me/health-consent');
    assert.equal(antes.status, 200);
    assert.deepEqual(antes.body, { health_consent: null, decided_at: null, version: null, available: true });
    await chamar('POST', '/api/users/me/health-consent', { consent: true });
    const depois = await chamar('GET', '/api/users/me/health-consent');
    assert.equal(depois.body.health_consent, 'yes');
    assert.equal(depois.body.version, HEALTH_CONSENT_VERSION);
    assert.ok(depois.body.decided_at);
  });

  test('POST: só o sim explícito; o resto é 400 e nada gravado', async () => {
    for (const corpo of [{}, { consent: 'true' }, { consent: 1 }, { consent: false }, { aceito: true }]) {
      const r = await chamar('POST', '/api/users/me/health-consent', corpo);
      assert.equal(r.status, 400, JSON.stringify(corpo));
      assert.equal(r.body.code, 'consent_required');
    }
    assert.equal(state.queries.filter((q) => /^UPDATE users/.test(q.text)).length, 0);
    const sim = await chamar('POST', '/api/users/me/health-consent', { consent: true });
    assert.equal(sim.status, 200);
    assert.equal(sim.body.health_consent, 'yes');
    const update = state.queries.find((q) => /^UPDATE users SET health_consent_at = NOW\(\)/.test(q.text));
    assert.deepEqual(update.params, [1, HEALTH_CONSENT_VERSION]);
  });

  test('sem login: 401 nas três rotas', async () => {
    for (const metodo of ['GET', 'POST', 'DELETE']) {
      const r = await chamar(metodo, '/api/users/me/health-consent', metodo === 'POST' ? { consent: true } : undefined, { semLogin: true });
      assert.equal(r.status, 401, metodo);
    }
    assert.equal(state.queries.length, 0);
  });

  test('DELETE: retira e apaga o plano e as marcas SÓ desta pessoa, numa transação', async () => {
    state.decidido = '2026-12-18T09:00:00.000Z';
    const r = await chamar('DELETE', '/api/users/me/health-consent', undefined, { user: 5 });
    assert.equal(r.status, 200);
    assert.equal(r.body.health_consent, null);
    assert.equal(r.body.plans_deleted, 2);
    assert.equal(r.body.relapse_marks_deleted, 3);
    const t = state.queries.map((q) => q.text);
    const plano = state.queries.find((q) => /^UPDATE missions SET urge_plan = NULL/.test(q.text));
    const marca = state.queries.find((q) => /^UPDATE checkins SET relapse = FALSE/.test(q.text));
    assert.match(plano.text, /WHERE user_id = \$1/);
    assert.match(marca.text, /WHERE user_id = \$1/);
    assert.deepEqual(plano.params, [5]);
    assert.deepEqual(marca.params, [5]);
    // O dia continua registrado: nada de DELETE nem de completed = false.
    assert.ok(!t.some((x) => /DELETE FROM checkins|completed = false/i.test(x)));
    const begin = t.indexOf('BEGIN');
    const commit = t.indexOf('COMMIT');
    const users = t.findIndex((x) => /^UPDATE users SET health_consent_at = NULL/.test(x));
    assert.ok(begin < users && users < t.indexOf(plano.text) && t.indexOf(marca.text) < commit);
  });

  test('antes da 026: GET diz indisponível; POST e DELETE dão 503 calmo', async () => {
    state.semColuna = true;
    const get = await chamar('GET', '/api/users/me/health-consent');
    assert.equal(get.body.health_consent, null);
    assert.equal(get.body.available, false);
    const post = await chamar('POST', '/api/users/me/health-consent', { consent: true });
    assert.equal(post.status, 503);
    assert.equal(post.body.code, 'health_consent_unavailable');
    const del = await chamar('DELETE', '/api/users/me/health-consent');
    assert.equal(del.status, 503);
    assert.ok(state.queries.some((q) => q.text === 'ROLLBACK'));
  });

  test('o «quando der vontade» nunca vai para o log (sucesso, 403, 503 e erro)', async () => {
    const linhas = [];
    const espioes = ['log', 'error', 'warn', 'info', 'debug'].map((nome) => mock.method(console, nome, (...args) => { linhas.push(args.map(String).join(' ')); }));
    try {
      state.decidido = '2026-12-18T09:00:00.000Z';
      await chamar('POST', '/api/missions', { title: 'Parar', category: 'saude', direction: 'menos', urge_plan: PLANO });
      state.decidido = null;
      await chamar('POST', '/api/missions', { title: 'Parar', category: 'saude', direction: 'menos', urge_plan: PLANO });
      state.semColuna = true;
      await chamar('POST', '/api/missions', { title: 'Parar', category: 'saude', direction: 'menos', urge_plan: PLANO });
      state.semColuna = false;
      state.explodir = true;
      const erro = await chamar('POST', '/api/missions', { title: 'Parar', category: 'saude', direction: 'menos', urge_plan: PLANO });
      assert.equal(erro.status, 500);
      await chamar('POST', '/api/missions/7/direction', { direction: 'menos', urge_plan: PLANO });
      await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true, note: PLANO });
      // JSON quebrado com o texto: o tratador final loga só o tipo.
      await fetch(baseUrl + '/api/missions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token(1)}`, 'Content-Type': 'application/json' },
        body: '{"urge_plan": "' + PLANO + '"'
      });
    } finally {
      for (const e of espioes) e.mock.restore();
    }
    assert.ok(linhas.length >= 1, 'o JSON quebrado gera ao menos uma linha de log');
    for (const linha of linhas) assert.ok(!linha.includes(PLANO), `vazou no log: ${linha}`);
  });
});

describe('o que sai com a conta', () => {
  const passo = (nome) => normalize(ACCOUNT_DELETION_STEPS.find((s) => s.name === nome).sql);
  test('marcas de recaída (checkins), plano (missions) e consentimento (users) saem', () => {
    assert.match(passo('checkins'), /^DELETE FROM checkins WHERE user_id = \$1/);
    assert.equal(passo('missoes'), 'DELETE FROM missions WHERE user_id = $1');
    assert.equal(passo('conta'), 'DELETE FROM users WHERE id = $1');
    assert.match(passo('plano_da_vontade_das_missoes_passadas'), /^UPDATE missions SET urge_plan = NULL WHERE user_id = \$1/);
  });
});

describe('o Grande Irmão não recebe o dado de saúde', () => {
  const base = {
    id: 7, user_id: 1, title: 'Parar de roer as unhas', category: 'rotina', mode: 'solo', level: 'iniciante', direction: 'menos',
    daily_minimum: '0', why_it_matters: 'quero mãos bonitas', fallback_plan: 'recomeço amanhã', proof_mode: 'self_report',
    started_at: '2026-12-10T08:00:00Z', ends_at: '2027-01-09T08:00:00Z'
  };
  const sensivel = {
    ...base, urge_plan: PLANO, direction_switched_at: '2026-12-12T10:00:00Z',
    health_consent_at: '2026-12-18T09:00:00Z', health_consent_version: 'saude-parar-1'
  };
  const checkinsBase = [{ day_number: 3, completed: true, note: 'fiz o combinado hoje de manhã', is_difficult: false }];
  const checkinsSensiveis = checkinsBase.map((c) => ({ ...c, relapse: true }));

  function semDadoSensivel(texto) {
    for (const proibido of [PLANO, 'urge_plan', 'relapse', 'health_consent', 'saude-parar-1', 'direction_switched']) {
      assert.ok(!String(texto).includes(proibido), `«${proibido}» entrou no prompt`);
    }
  }

  test('prompt do Solo: idêntico com ou sem os campos novos (instantâneo)', () => {
    const sem = assistant.buildMissionContext(base, 'como resisto hoje?', 'memória', checkinsBase);
    const com = assistant.buildMissionContext(sensivel, 'como resisto hoje?', 'memória', checkinsSensiveis);
    assert.equal(com, sem);
    semDadoSensivel(com);
  });

  test('prompt do Duo: idêntico com ou sem os campos novos', () => {
    const sem = buildDuoMissionContext(base, 'como seguimos?');
    const com = buildDuoMissionContext(sensivel, 'como seguimos?');
    assert.equal(com, sem);
    semDadoSensivel(com);
  });

  test('memória e resposta de reserva: idênticas com ou sem os campos novos', () => {
    assert.equal(assistant.buildContextSummary('', checkinsSensiveis, 'pergunta', 'resposta'),
      assistant.buildContextSummary('', checkinsBase, 'pergunta', 'resposta'));
    const reservaCom = assistant.buildLocalAssistantFallback(sensivel, checkinsSensiveis, 'pergunta');
    assert.equal(reservaCom, assistant.buildLocalAssistantFallback(base, checkinsBase, 'pergunta'));
    semDadoSensivel(reservaCom);
    semDadoSensivel(assistant.SYSTEM_PROMPT);
  });
});
