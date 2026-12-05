// Duração da missão (decisão de 05/12): 7, 14 ou 30 dias, gravada no
// duration_days e usada no ends_at. Sem o campo, 30, como antes.
// Banco simulado, sem Postgres.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const missionsRouter = require('../routes/missions');
const { MERIT_MIN_DAYS } = require('../lib/merit');

const DAY_MS = 24 * 60 * 60 * 1000;

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

const state = { inserts: [], updates: [], all: [] };

// Só o UPDATE da criação (WHERE id = $3) conta. Os UPDATEs de
// healWaitingSoloMissions começam igual, mas não têm esse WHERE.
function isActivateUpdate(text) {
  return /^UPDATE missions SET status = 'active'/i.test(text) && /WHERE id = \$3/i.test(text);
}

function handle(sql, params = []) {
  const text = normalize(sql);
  state.all.push(text);
  if (/^INSERT INTO missions/i.test(text)) {
    state.inserts.push({ text, params });
    return { rows: [{ id: 70, user_id: params[0], title: params[1], status: 'waiting' }] };
  }
  if (isActivateUpdate(text)) {
    state.updates.push({ text, params });
    return {
      rows: [{ id: 70, user_id: 1, status: 'active', started_at: params[0], ends_at: params[1], duration_days: params[3] }]
    };
  }
  return { rows: [] };
}

const app = express();
app.use(express.json());
app.use('/api/missions', missionsRouter);

let server;
let baseUrl;

async function create(body) {
  const token = jwt.sign({ userId: 1 }, process.env.JWT_SECRET);
  const response = await fetch(baseUrl + '/api/missions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const raw = await response.text();
  return { status: response.status, body: raw ? JSON.parse(raw) : {} };
}

const BASE = { title: 'Ler uma página', category: 'leitura' };

function lastUpdate() {
  assert.equal(
    state.updates.length,
    1,
    'UPDATEs de ativação: ' + state.updates.length + '. SQL visto:\n' +
      state.all.filter((t) => /^UPDATE missions/i.test(t)).join('\n')
  );
  const { text, params } = state.updates[0];
  assert.match(text, /duration_days = \$4/);
  return { days: params[3], spanMs: new Date(params[1]).getTime() - new Date(params[0]).getTime() };
}

describe('duração da missão', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = 'http://127.0.0.1:' + server.address().port;
  });

  after(async () => {
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    state.inserts = [];
    state.updates = [];
    state.all = [];
  });

  test('sem o campo: 30 dias, como antes', async () => {
    const res = await create({ ...BASE });
    assert.equal(res.status, 201);
    const { days, spanMs } = lastUpdate();
    assert.equal(days, 30);
    assert.equal(spanMs, 30 * DAY_MS);
  });

  for (const n of [7, 14, 30]) {
    test(n + ' dias: grava a duração e o fim acompanha', async () => {
      const res = await create({ ...BASE, duration_days: n });
      assert.equal(res.status, 201);
      const { days, spanMs } = lastUpdate();
      assert.equal(days, n);
      assert.equal(spanMs, n * DAY_MS);
    });
  }

  test('número em texto também vale', async () => {
    const res = await create({ ...BASE, duration_days: '14' });
    assert.equal(res.status, 201);
    assert.equal(lastUpdate().days, 14);
  });

  test('o INSERT não muda: a duração entra só no UPDATE', async () => {
    await create({ ...BASE, duration_days: 7 });
    assert.equal(state.inserts.length, 1);
    assert.doesNotMatch(state.inserts[0].text, /duration_days/);
  });

  test('negado: duração fora de 7, 14 e 30 dá 400 e nada é criado', async () => {
    for (const bad of [0, 1, 10, 31, -7, 7.5, 'abc', true, [7], { n: 7 }]) {
      state.inserts = [];
      state.updates = [];
      const res = await create({ ...BASE, duration_days: bad });
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal(res.body.code, 'invalid_duration');
      assert.equal(state.inserts.length, 0);
      assert.equal(state.updates.length, 0);
    }
  });

  test('mérito continua pedindo 30 dias', () => {
    assert.equal(MERIT_MIN_DAYS, 30);
  });
});