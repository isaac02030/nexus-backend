// Auditoria do Argos (30/11), pacote 1, parte do servidor. Banco simulado;
// o SQL da inscrição e do consentimento foi conferido num Postgres descartável.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';
process.env.NODE_ENV = 'test';

const { router: notificationsRouter } = require('../routes/notifications');
const usersRouter = require('../routes/users');
const missionsRouter = require('../routes/missions');
const { MISSION_COLUMNS_PUBLIC, MISSION_COLUMNS_PRIVATE, publicMission } = require('../lib/mission-public');

const app = express();
app.use(express.json());
app.use('/api/notifications', notificationsRouter);
app.use('/api/users', usersRouter);
app.use('/api/missions', missionsRouter);

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

const st = {};
function reset() {
  st.queries = [];
  st.contextsMissing = false;
  st.contextsFail = false;
  st.missionRows = [];
}

function handle(sql, params = []) {
  const text = normalize(sql);
  st.queries.push({ text, params });
  if (/^DELETE FROM assistant_contexts WHERE user_id = \$1$/.test(text)) {
    if (st.contextsMissing) throw Object.assign(new Error('relation "assistant_contexts" does not exist'), { code: '42P01' });
    if (st.contextsFail) throw Object.assign(new Error('falha'), { code: 'XX000' });
    return { rows: [], rowCount: 2 };
  }
  if (/^UPDATE users SET note_consent = FALSE/.test(text)) {
    return { rows: [{ choice: 'false', decided_at: new Date().toISOString(), version: 'x' }], rowCount: 1 };
  }
  if (/^UPDATE checkins SET note = NULL/.test(text)) return { rows: [], rowCount: 3 };
  if (/^DELETE FROM push_subscriptions WHERE user_id = \$1 AND endpoint = \$2$/.test(text)) return { rows: [], rowCount: 1 };
  if (/^SELECT m\.\*/.test(text)) return { rows: st.missionRows };
  // /subscribe relê a versão da senha com a linha travada (sem troca: vazio).
  if (/AS password_changed_ms FROM users WHERE id = \$1 FOR SHARE$/.test(text)) return { rows: [{ password_changed_ms: null }], rowCount: 1 };
  return { rows: [], rowCount: 0 };
}

const SECRET = process.env.JWT_SECRET;
const tokenFor = (id, opts = {}) => jwt.sign({ userId: id }, opts.secret || SECRET, opts.expiresIn ? { expiresIn: opts.expiresIn } : undefined);
let server;
let baseUrl;
const logs = [];

async function call(method, p, { token = tokenFor(1), body } = {}) {
  const r = await fetch(`${baseUrl}${p}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body == null ? {} : { 'Content-Type': 'application/json' }) },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const raw = await r.text();
  return { status: r.status, body: raw ? JSON.parse(raw) : {} };
}

const FCM = 'https://fcm.googleapis.com/fcm/send/abc123';
// Chaves de mentira, só com o formato aceito (nenhuma chave real).
const KEYS = { p256dh: 'chave-p256dh-de-teste', auth: 'chave-auth-de-teste' };

describe('auditoria 30/11, pacote 1 (servidor)', { concurrency: 1 }, () => {
  before(async () => {
    reset();
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    for (const name of ['log', 'error', 'warn', 'info']) mock.method(console, name, (...args) => { logs.push(args); });
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    reset();
    logs.length = 0;
  });

  // ---------- 1. Sessão ----------

  test('token vencido: 401 session_ended (antes 403), sem consultar o banco', async () => {
    const expired = jwt.sign({ userId: 1, exp: Math.floor(Date.now() / 1000) - 60 }, SECRET);
    const res = await call('DELETE', '/api/notifications/subscribe', { token: expired, body: { endpoint: FCM } });
    assert.equal(res.status, 401);
    assert.equal(res.body.code, 'session_ended');
    assert.equal(res.body.error, 'Sessão encerrada. Entre de novo.');
    assert.equal(st.queries.length, 0);
  });

  test('token com outro segredo ou estragado: 401 session_ended', async () => {
    for (const token of [tokenFor(1, { secret: 'outro-segredo' }), 'nao.e.um.jwt', 'abc']) {
      const res = await call('GET', '/api/missions', { token });
      assert.equal(res.status, 401, token);
      assert.equal(res.body.code, 'session_ended');
    }
  });

  test('token sem userId válido: 401 session_ended; sem token: 401 como antes', async () => {
    const bad = jwt.sign({ userId: 'x' }, SECRET);
    assert.equal((await call('GET', '/api/missions', { token: bad })).body.code, 'session_ended');
    assert.equal((await call('GET', '/api/missions', { token: null })).status, 401);
  });

  test('token válido continua passando', async () => {
    assert.equal((await call('GET', '/api/missions')).status, 200);
  });

  // ---------- 2. Push ----------

  test('inscrever: um dono por endpoint, com trava por endpoint, na mesma transação', async () => {
    const res = await call('POST', '/api/notifications/subscribe', { body: { subscription: { endpoint: FCM, keys: KEYS } } });
    assert.equal(res.status, 200);
    const texts = st.queries.map((q) => q.text);
    const begin = texts.indexOf('BEGIN');
    const versao = texts.findIndex((t) => /AS password_changed_ms FROM users WHERE id = \$1 FOR SHARE$/.test(t));
    assert.ok(begin < versao, 'a versão da senha é conferida dentro da transação');
    const lock = texts.findIndex((t) => t === 'SELECT pg_advisory_xact_lock(hashtext($1))');
    assert.ok(versao < lock);
    const del = texts.findIndex((t) => t === 'DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id <> $2');
    const ins = texts.findIndex((t) => /^INSERT INTO push_subscriptions/.test(t));
    const commit = texts.indexOf('COMMIT');
    assert.ok(begin >= 0 && begin < lock && lock < del && del < ins && ins < commit, texts.join(' | '));
    assert.deepEqual(st.queries[del].params, [FCM, 1]);
  });

  test('serviços de push conhecidos passam', async () => {
    for (const endpoint of [FCM, 'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://web.push.apple.com/QGuQ', 'https://wns2-par02p.notify.windows.com/w/?token=abc']) {
      const res = await call('POST', '/api/notifications/subscribe', { body: { subscription: { endpoint, keys: KEYS } } });
      assert.equal(res.status, 200, endpoint);
    }
  });

  test('negado: endpoint que não é https de serviço de push conhecido: 400, nada gravado', async () => {
    const bad = [
      'http://fcm.googleapis.com/fcm/send/abc', 'https://exemplo.invalid/push', 'https://fcm.googleapis.com.exemplo.invalid/x',
      'https://push.apple.com/x', 'https://evilpush.apple.com.exemplo.invalid/x', 'https://fcm.googleapis.com:8443/x',
      'https://user:pw@fcm.googleapis.com/x', 'https://127.0.0.1/x', 'ftp://fcm.googleapis.com/x', 'nao é url',
      `https://fcm.googleapis.com/${'a'.repeat(1000)}`, 123, null
    ];
    for (const endpoint of bad) {
      const res = await call('POST', '/api/notifications/subscribe', { body: { subscription: { endpoint, keys: KEYS } } });
      assert.equal(res.status, 400, String(endpoint).slice(0, 60));
      assert.equal(res.body.code, 'invalid_subscription');
    }
    assert.equal(st.queries.some((q) => /push_subscriptions/.test(q.text)), false);
  });

  test('negado: keys ausentes ou estranhas: 400 (antes 500)', async () => {
    for (const subscription of [{ endpoint: FCM }, { endpoint: FCM, keys: {} }, { endpoint: FCM, keys: { p256dh: KEYS.p256dh } },
      { endpoint: FCM, keys: { p256dh: '<script>', auth: KEYS.auth } }, { endpoint: FCM, keys: 'x' }]) {
      const res = await call('POST', '/api/notifications/subscribe', { body: { subscription } });
      assert.equal(res.status, 400, JSON.stringify(subscription).slice(0, 60));
    }
    assert.equal((await call('POST', '/api/notifications/subscribe', { body: {} })).status, 400);
  });

  test('cancelar: apaga só o endpoint da própria pessoa', async () => {
    const res = await call('DELETE', '/api/notifications/subscribe', { token: tokenFor(7), body: { endpoint: FCM } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { removed: true });
    const q = st.queries.find((item) => /^DELETE FROM push_subscriptions/.test(item.text));
    assert.equal(q.text, 'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2');
    assert.deepEqual(q.params, [7, FCM]);
  });

  test('negado: cancelar sem login 401; sem endpoint 400', async () => {
    assert.equal((await call('DELETE', '/api/notifications/subscribe', { token: null, body: { endpoint: FCM } })).status, 401);
    assert.equal((await call('DELETE', '/api/notifications/subscribe', { body: {} })).status, 400);
    assert.equal(st.queries.some((q) => /push_subscriptions/.test(q.text)), false);
  });

  // ---------- 3. Consentimento ----------

  test('retirar o consentimento apaga também a memória do assistente da pessoa', async () => {
    const res = await call('DELETE', '/api/users/me/note-consent', { token: tokenFor(4) });
    assert.equal(res.status, 200);
    const texts = st.queries.map((q) => q.text);
    const del = st.queries.find((q) => /^DELETE FROM assistant_contexts/.test(q.text));
    assert.deepEqual(del.params, [4]);
    assert.ok(texts.indexOf('COMMIT') > texts.findIndex((t) => /^DELETE FROM assistant_contexts/.test(t)));
  });

  test('antes da 019 (sem a tabela): o consentimento sai mesmo assim, só esse passo é desfeito', async () => {
    st.contextsMissing = true;
    const res = await call('DELETE', '/api/users/me/note-consent');
    assert.equal(res.status, 200);
    const texts = st.queries.map((q) => q.text);
    assert.ok(texts.includes('ROLLBACK TO SAVEPOINT memoria_assistente'));
    assert.ok(texts.includes('COMMIT'));
  });

  test('negado: outro erro ao apagar a memória: nada é confirmado (500, ROLLBACK)', async () => {
    st.contextsFail = true;
    const res = await call('DELETE', '/api/users/me/note-consent');
    assert.equal(res.status, 500);
    const texts = st.queries.map((q) => q.text);
    assert.equal(texts.includes('COMMIT'), false);
    assert.ok(texts.includes('ROLLBACK'));
  });

  // ---------- 4. Missões sem contatos ----------

  test('GET /api/missions e /:id não devolvem os contatos da Porta Aberta', async () => {
    st.missionRows = [{ id: 5, user_id: 1, title: 'Ler', status: 'active', user_contact: '@eu', partner_contact: '@outro', partner_name: 'ana', counterpart_user_id: 2, desconhecido: 'x' }];
    const list = await call('GET', '/api/missions');
    assert.equal(list.status, 200);
    assert.equal(list.body[0].user_contact, undefined);
    assert.equal(list.body[0].partner_contact, undefined);
    assert.equal(list.body[0].desconhecido, undefined, 'lista fechada: campo fora da lista não sai');
    assert.equal(list.body[0].partner_name, 'ana');
    assert.equal(typeof list.body[0].matching_enabled, 'boolean');
    const one = await call('GET', '/api/missions/5');
    assert.equal(one.status, 200);
    assert.equal(one.body.user_contact, undefined);
    assert.equal(one.body.partner_contact, undefined);
    assert.equal(one.body.title, 'Ler');
  });

  test('guarda: toda coluna de missions nas migrações está numa das listas (pública ou privada)', () => {
    const dir = path.join(__dirname, '..', 'migrations');
    const sql = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n')
      .replace(/--[^\n]*/g, '');
    const cols = new Set();
    const create = sql.match(/CREATE TABLE IF NOT EXISTS missions \(([\s\S]*?)\n\);/);
    for (const [, c] of create[1].matchAll(/^\s*(\w+) /gm)) cols.add(c);
    for (const [, body] of sql.matchAll(/ALTER TABLE missions([\s\S]*?);/g)) {
      for (const [, c] of body.matchAll(/ADD COLUMN IF NOT EXISTS (\w+)/g)) cols.add(c);
    }
    assert.ok(cols.size >= 30, `poucas colunas lidas: ${cols.size}`);
    for (const c of cols) {
      assert.ok(MISSION_COLUMNS_PUBLIC.includes(c) || MISSION_COLUMNS_PRIVATE.includes(c), `missions.${c} sem lista`);
    }
    assert.deepEqual(MISSION_COLUMNS_PUBLIC.filter((c) => MISSION_COLUMNS_PRIVATE.includes(c)), []);
    assert.deepEqual(publicMission({ user_contact: 'x', partner_contact: 'y', id: 1 }), { id: 1 });
  });

  test('os campos que o site v2 lê das missões continuam saindo', () => {
    // Conferido no nexus-v2 (main): nenhum lê user_contact/partner_contact.
    for (const f of ['id', 'title', 'status', 'mode', 'daily_minimum', 'why_it_matters', 'started_at', 'duration_days',
      'partner_id', 'partner_name', 'mission_weekdays', 'proof_mode', 'category', 'area', 'subject']) {
      assert.ok(MISSION_COLUMNS_PUBLIC.includes(f) || ['partner_name'].includes(f), f);
    }
  });

  // ---------- 5. Rotas do app antigo ----------

  test('/notifications/checkin e /message: 410, sem consultar missão nem mandar push', async () => {
    for (const p of ['/api/notifications/checkin', '/api/notifications/message']) {
      st.queries = [];
      const res = await call('POST', p, { body: { mission_id: 5, sender_name: 'Equipe Nexus' } });
      assert.equal(res.status, 410, p);
      assert.equal(res.body.code, 'gone');
      assert.equal(st.queries.length, 0, p);
    }
    assert.equal((await call('POST', '/api/notifications/message', { token: null })).status, 401);
  });
});
