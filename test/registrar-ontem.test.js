// Registrar ontem (Parte 3, 17/12): só ontem, uma vez, até 12h, sem editar.
// Banco simulado; a hora é controlada com mock.timers.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { splitDoneDays } = require('../lib/mission-days');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const checkinsRouter = require('../routes/checkins');

const app = express();
app.use(express.json());
app.use('/api/checkins', checkinsRouter);

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

const state = { queries: [], inserirRecusa: false, jaFeitoOntem: false, diasAtras: 9, semColuna: false, status: 'active', dono: 1, linhasGet: [] };
const MISSAO = {
  id: 7, partner_id: null, duration_days: 30,
  get user_id() { return state.dono; },
  get status() { return state.status; },
  get started_at() { return new Date(Date.now() - state.diasAtras * 24 * 60 * 60 * 1000).toISOString(); },
  proof_mode: 'self_report', mission_weekdays: null, title: 'Ler'
};

function handle(sql, params = []) {
  const texto = normalize(sql);
  state.queries.push({ texto, params });
  if (/FROM missions/i.test(texto)) return { rows: [{ ...MISSAO }] };
  if (/FROM users/i.test(texto)) return { rows: [{ timezone: 'Europe/Lisbon', reminder_time: '08:00' }] };
  if (/^SELECT completed FROM checkins/i.test(texto)) return { rows: state.jaFeitoOntem ? [{ completed: true }] : [] };
  if (/^SELECT c\.\*, u\.username FROM checkins c/i.test(texto)) return { rows: state.linhasGet };
  if (/^INSERT INTO checkins/i.test(texto)) {
    if (state.semColuna) throw Object.assign(new Error('coluna'), { code: '42703' });
    if (state.inserirRecusa) return { rows: [] };
    return { rows: [{ id: 1, mission_id: 7, user_id: 1, day_number: Number(params[2]), completed: true, logged_late: true, created_at: new Date() }] };
  }
  return { rows: [], rowCount: 0 };
}

let server;
let baseUrl;
const token = jwt.sign({ userId: 1 }, process.env.JWT_SECRET);

async function registrar(corpo) {
  const r = await fetch(baseUrl + '/api/checkins', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(corpo)
  });
  const texto = await r.text();
  return { status: r.status, body: texto ? JSON.parse(texto) : {} };
}

describe('registrar ontem', { concurrency: 1 }, () => {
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
    state.queries = [];
    state.inserirRecusa = false;
    state.jaFeitoOntem = false;
    state.diasAtras = 9;
    state.semColuna = false;
    state.status = 'active';
    state.dono = 1;
  });

  test('for_day inválido: 400', async () => {
    const r = await registrar({ mission_id: 7, for_day: '2' });
    assert.equal(r.status, 400);
  });

  test('ontem com dia difícil: 400', async () => {
    const r = await registrar({ mission_id: 7, for_day: 'yesterday', difficult: true, minimum_done: true });
    assert.equal(r.status, 400);
  });

  test('depois das 12h: 400', async () => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T13:00:00') });
    try {
      const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(r.status, 400);
      assert.match(r.body.error, /12h/);
    } finally {
      mock.timers.reset();
    }
  });

  test('11h59 ainda dá: 201', async () => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T11:59:00') });
    try {
      const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(r.status, 201);
    } finally {
      mock.timers.reset();
    }
  });

  test('12h01 já não dá: 400', async () => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T12:01:00') });
    try {
      const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(r.status, 400);
    } finally {
      mock.timers.reset();
    }
  });

  test('Dia 0 (missão começou hoje): 400', async () => {
    state.diasAtras = 0;
    const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
    assert.equal(r.status, 400);
  });

  test('ontem já registrado: 400', async () => {
    state.jaFeitoOntem = true;
    const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
    assert.equal(r.status, 400);
  });

  test('missão terminada: 400', async () => {
    state.status = 'completed';
    const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
    assert.equal(r.status, 400);
  });

  test('não participante: 404', async () => {
    state.dono = 2;
    const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
    assert.equal(r.status, 404);
  });

  test('ontem ok antes das 12h: 201 com logged_late e ON CONFLICT DO NOTHING', async () => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T09:00:00') });
    try {
      const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(r.status, 201);
      assert.equal(r.body.logged_late, true);
      const inserir = state.queries.find((q) => /^INSERT INTO checkins/i.test(q.texto));
      assert.ok(inserir, 'não inseriu');
      assert.match(inserir.texto, /ON CONFLICT \(mission_id, user_id, day_number\) DO NOTHING/);
      assert.doesNotMatch(inserir.texto, /DO UPDATE/);
      assert.match(inserir.texto, /logged_late/);
    } finally {
      mock.timers.reset();
    }
  });

  test('Dia 30 ontem: aceita e conclui', async () => {
    state.diasAtras = 30;
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T09:00:00') });
    try {
      const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(r.status, 201);
      assert.equal(r.body.day, 30);
    } finally {
      mock.timers.reset();
    }
  });

  test('Passou do último dia: 400', async () => {
    state.diasAtras = 40;
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T09:00:00') });
    try {
      const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(r.status, 400);
    } finally {
      mock.timers.reset();
    }
  });

  test('GET do parceiro: só o booleano logged_late, sem hora nem nota', async () => {
    state.linhasGet = [{ mission_id: 7, user_id: 2, username: 'par', day_number: 3, completed: true, is_difficult: false, note: 'segredo', logged_late: true, created_at: '2026-12-16T22:00:00Z' }];
    const r = await fetch(baseUrl + '/api/checkins/7', { headers: { Authorization: 'Bearer ' + token } });
    const j = await r.json();
    const item = j.progress[2].checkins[0];
    assert.equal(item.logged_late, true);
    assert.equal(item.created_at, undefined);
    assert.equal(item.note, undefined);
  });

  test('a trilha: check-in tardio não cobre o dia do created_at', () => {
    const inicio = new Date('2026-12-01T12:00:00Z').toISOString();
    const rows = [
      { day_number: 3, completed: true, logged_late: true, created_at: '2026-12-05T12:00:00Z' },
      { day_number: 4, completed: true, created_at: '2026-12-06T12:00:00Z' }
    ];
    const { stored, forMisses } = splitDoneDays(rows, inicio, 'Europe/Lisbon', 7);
    assert.ok(stored.has(3) && stored.has(4));
    assert.ok(forMisses.has(3) && forMisses.has(4));
    assert.ok(!forMisses.has(5), 'o dia em que o tardio foi criado não podia ficar coberto');
  });
});
