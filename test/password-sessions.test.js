// Senha e sessões (migração 028): trocar a senha encerra as sessões
// emitidas antes. Sem banco real e sem segredo de verdade.
process.env.JWT_SECRET = 'teste-apenas-local';

const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const auth = require('../middleware/auth');
const { resetAllAttempts } = require('../lib/password-attempts');
const { emitir } = require('../lib/recovery-key');
const {
  AUTH_USER_SQL, PASSWORD_VERSION_SQL, assinarSessao, normalizarVersao, sessaoAnteriorATroca
} = require('../lib/password-sessions');

const norm = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const TROCA = Date.UTC(2026, 11, 22, 12, 0, 0, 500); // 12:00:00.500 UTC

describe('sessaoAnteriorATroca: versão da senha e o segundo do iat', () => {
  test('senha nunca trocada (vazio ou 028 ausente): qualquer sessão válida passa', () => {
    for (const vazio of [null, undefined, '']) {
      assert.equal(sessaoAnteriorATroca({ iat: 1, pv: 0 }, vazio), false);
      assert.equal(sessaoAnteriorATroca({ iat: 1, pv: TROCA }, vazio), false); // 028 revertida
      assert.equal(sessaoAnteriorATroca({ iat: 1 }, vazio), false);
    }
  });

  test('com versão: só a versão atual passa', () => {
    assert.equal(sessaoAnteriorATroca({ iat: 1, pv: TROCA }, TROCA), false);
    assert.equal(sessaoAnteriorATroca({ iat: 1, pv: TROCA }, String(TROCA)), false); // bigint do pg vem texto
  });

  test('negado: versão antiga, zero, de outra troca, ou estranha', () => {
    const agoraS = Math.floor(TROCA / 1000) + 3600; // iat depois da troca não salva versão errada
    for (const pv of [0, TROCA - 1, TROCA + 1, String(TROCA), null, -5, 1.5]) {
      assert.equal(sessaoAnteriorATroca({ iat: agoraS, pv }, TROCA), true, String(pv));
    }
  });

  test('negado: sessão antiga sem versão no mesmo segundo da troca, antes ou depois', () => {
    assert.equal(sessaoAnteriorATroca({ iat: Math.floor(TROCA / 1000) }, TROCA), true);
    const redondo = Date.UTC(2026, 11, 22, 12, 0, 0, 0);
    assert.equal(sessaoAnteriorATroca({ iat: redondo / 1000 }, redondo), true);
  });

  test('sessão antiga sem versão só passa se o segundo inteiro for depois da troca', () => {
    assert.equal(sessaoAnteriorATroca({ iat: Math.floor(TROCA / 1000) + 1 }, TROCA), false);
  });

  test('negado: sem iat ou com troca ilegível, fecha', () => {
    assert.equal(sessaoAnteriorATroca({ userId: 1 }, TROCA), true);
    assert.equal(sessaoAnteriorATroca({ iat: 'x' }, TROCA), true);
    assert.equal(sessaoAnteriorATroca({ iat: 9e9, pv: 1 }, 'abc'), true);
  });
});

describe('assinarSessao', () => {
  test('leva só id, apelido e a versão; validade de 30 dias', () => {
    const dados = jwt.decode(assinarSessao({ id: 3, username: 'ana' }, String(TROCA)));
    assert.equal(dados.pv, TROCA);
    assert.equal(dados.exp - dados.iat, 30 * 86400);
    assert.deepEqual(Object.keys(dados).sort(), ['exp', 'iat', 'pv', 'userId', 'username']);
  });

  test('versão vazia ou estranha vira 0; nada da senha nem do hash no token', () => {
    for (const v of [undefined, null, '', 'abc', -1]) {
      assert.equal(jwt.decode(assinarSessao({ id: 3, username: 'a' }, v)).pv, 0);
    }
    assert.equal(normalizarVersao('1797940800500'), 1797940800500);
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'password-sessions.js'), 'utf8');
    const assinatura = src.slice(src.indexOf('function assinarSessao'), src.indexOf('function normalizarVersao'));
    assert.doesNotMatch(assinatura, /password|hash/i);
  });

  test('a consulta do login não quebra sem a 028 (to_jsonb) e não traz a senha', () => {
    assert.match(AUTH_USER_SQL, /to_jsonb\(users\) ->> 'password_changed_at'/);
    assert.match(AUTH_USER_SQL, /WHERE id = \$1/);
    assert.doesNotMatch(AUTH_USER_SQL, /password[^_]|password$/);
    assert.equal(AUTH_USER_SQL.includes(PASSWORD_VERSION_SQL), true);
  });
});

// --- middleware/auth.js e /recover com banco simulado ---

const estado = { id: 7, email: 'pessoa@exemplo.test', hash: null, trocaMs: null, existe: true, pushApagados: [] };
const falha = { auth: null, update: null };
let updates = [];

function handle(sql, params = []) {
  if (sql === AUTH_USER_SQL) {
    if (falha.auth) throw falha.auth;
    if (!estado.existe || Number(params[0]) !== estado.id) return { rows: [] };
    return { rows: [{ ok: 1, password_changed_ms: estado.trocaMs === null ? null : String(estado.trocaMs) }] };
  }
  const texto = String(sql).replace(/\s+/g, ' ').trim();
  if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(texto)) return { rows: [] };
  if (texto === 'DELETE FROM push_subscriptions WHERE user_id = $1') {
    estado.pushApagados.push(params[0]);
    return { rows: [], rowCount: 1 };
  }
  if (/^SELECT id, email, password FROM users WHERE id = \$1$/.test(texto)) {
    return { rows: [{ id: estado.id, email: estado.email, password: estado.hash }] };
  }
  if (/^(WITH troca AS \()?UPDATE users SET password = \$1/.test(texto)) {
    updates.push({ texto, params });
    const comHora = /password_changed_at = \$4/.test(texto);
    if (comHora && falha.update) throw falha.update;
    if (params[2] !== estado.hash) return { rows: [] };
    estado.hash = params[0];
    if (comHora) estado.trocaMs = params[3].getTime();
    return { rows: [{ id: estado.id }] };
  }
  throw new Error('consulta inesperada: ' + texto.slice(0, 80));
}

const app = express();
app.use(express.json());
app.get('/protegida', auth, (req, res) => res.json({ ok: true, userId: req.user.userId }));
app.use('/api/users', require('../routes/recovery'));

let server;
let baseUrl;

async function pedir(metodo, caminho, corpo, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(baseUrl + caminho, { method: metodo, headers, body: corpo ? JSON.stringify(corpo) : undefined });
  const bruto = await r.text();
  return { status: r.status, dados: bruto ? JSON.parse(bruto) : {} };
}

function erro(code) {
  const e = new Error('falha simulada');
  e.code = code;
  return e;
}

describe('auth e troca de senha (banco simulado)', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', async (sql, params) => handle(sql, params));
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(async () => {
    resetAllAttempts();
    estado.hash = await bcrypt.hash('senha-antiga', 4);
    estado.trocaMs = null;
    estado.existe = true;
    estado.pushApagados = [];
    falha.auth = null;
    falha.update = null;
    updates = [];
  });

  test('sem troca registrada (ou sem a 028): sessão antiga segue valendo', async () => {
    const antiga = jwt.sign({ userId: 7 }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const r = await pedir('GET', '/protegida', null, antiga);
    assert.equal(r.status, 200);
  });

  test('negado: sessão de antes da troca leva 401 session_ended', async () => {
    const antes = assinarSessao({ id: 7, username: 'a' }); // versão 0
    estado.trocaMs = Date.now() - 1000;
    const r = await pedir('GET', '/protegida', null, antes);
    assert.equal(r.status, 401);
    assert.equal(r.dados.code, 'session_ended');
    assert.equal(r.dados.error, 'Sessão encerrada. Entre de novo.');
  });

  test('sessão nova, de depois da troca, entra', async () => {
    estado.trocaMs = Date.now() - 1000;
    const r = await pedir('GET', '/protegida', null, assinarSessao({ id: 7, username: 'a' }, estado.trocaMs));
    assert.equal(r.status, 200);
  });

  test('negado: conta inexistente continua 401 mesmo sem troca', async () => {
    estado.existe = false;
    const r = await pedir('GET', '/protegida', null, assinarSessao({ id: 7, username: 'a' }));
    assert.equal(r.status, 401);
    assert.equal(r.dados.code, 'session_ended');
  });

  test('negado: erro de banco na conferência fecha com 503 (inclusive 42703)', async () => {
    for (const code of ['ECONNREFUSED', '42703', '42P01', '57014']) {
      falha.auth = erro(code);
      const r = await pedir('GET', '/protegida', null, assinarSessao({ id: 7, username: 'a' }));
      assert.equal(r.status, 503, code);
      assert.equal(r.dados.code, 'auth_unavailable');
    }
  });

  test('troca pela chave: grava a hora e encerra as sessões de antes', async () => {
    const antes = assinarSessao({ id: 7, username: 'a' });
    assert.equal((await pedir('GET', '/protegida', null, antes)).status, 200);

    const chave = emitir({ id: 7, email: estado.email, password: estado.hash });
    const inicio = Date.now();
    const r = await pedir('POST', '/api/users/recover', { email: estado.email, key: chave, password: 'senha-nova-segura' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.dados, { ok: true }); // sem token: a tela pede para entrar de novo
    assert.equal(updates.length, 1);
    assert.match(updates[0].texto, /password_changed_at = \$4/);
    // Na mesma transação, as inscrições de push da pessoa saem (commit à parte, para o sim do Isaac).
    assert.deepEqual(estado.pushApagados, [7]);
    assert.ok(updates[0].params[3] instanceof Date);
    assert.ok(estado.trocaMs >= inicio && estado.trocaMs <= Date.now());

    const depois = await pedir('GET', '/protegida', null, antes);
    assert.equal(depois.status, 401);
    assert.equal(depois.dados.code, 'session_ended');
    // Quem entra de novo, com a senha nova, recebe sessão que vale.
    assert.equal((await pedir('GET', '/protegida', null, assinarSessao({ id: 7, username: 'a' }, estado.trocaMs))).status, 200);
  });

  test('sem a 028 (42703 no UPDATE): troca a senha como antes, sem a hora', async () => {
    falha.update = erro('42703');
    const chave = emitir({ id: 7, email: estado.email, password: estado.hash });
    const r = await pedir('POST', '/api/users/recover', { email: estado.email, key: chave, password: 'senha-nova-segura' });
    assert.equal(r.status, 200);
    assert.equal(updates.length, 2);
    assert.doesNotMatch(updates[1].texto, /password_changed_at/);
    assert.deepEqual(estado.pushApagados, [7]);
    assert.equal(estado.trocaMs, null);
    assert.ok(await bcrypt.compare('senha-nova-segura', estado.hash));
  });

  test('negado: outro erro no UPDATE = 503 e a senha não muda', async () => {
    falha.update = erro('57014');
    const hashAntes = estado.hash;
    const chave = emitir({ id: 7, email: estado.email, password: estado.hash });
    const r = await pedir('POST', '/api/users/recover', { email: estado.email, key: chave, password: 'senha-nova-segura' });
    assert.equal(r.status, 503);
    assert.equal(r.dados.code, 'recovery_unavailable');
    assert.equal(updates.length, 1);
    assert.equal(estado.hash, hashAntes);
    assert.equal(estado.trocaMs, null);
  });

  test('negado: chave usada de novo não grava nova hora', async () => {
    const chave = emitir({ id: 7, email: estado.email, password: estado.hash });
    assert.equal((await pedir('POST', '/api/users/recover', { email: estado.email, key: chave, password: 'senha-nova-segura' })).status, 200);
    const primeira = estado.trocaMs;
    const r = await pedir('POST', '/api/users/recover', { email: estado.email, key: chave, password: 'outra-senha-nova' });
    assert.equal(r.status, 400);
    assert.equal(estado.trocaMs, primeira);
  });
});

describe('migração 028', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '028_password_sessions.sql'), 'utf8');
  const corpo = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');

  test('só acrescenta duas colunas vazias, sem DROP, UPDATE, DELETE, DEFAULT ou NOT NULL', () => {
    assert.match(corpo, /ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ/);
    assert.match(corpo, /ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ/);
    assert.doesNotMatch(corpo, /\b(DROP|UPDATE|DELETE|DEFAULT|NOT NULL|TRUNCATE)\b/i);
  });

  test('lock_timeout, registro em schema_migrations e caminho de volta', () => {
    assert.match(corpo, /BEGIN;\s*SET LOCAL lock_timeout = '3s';/);
    assert.match(corpo, /VALUES \('028_password_sessions'\)\s*ON CONFLICT \(version\) DO NOTHING;\s*COMMIT;/);
    assert.match(sql, /--\s+ALTER TABLE users DROP COLUMN IF EXISTS password_changed_at;/);
    assert.match(sql, /--\s+ALTER TABLE users DROP COLUMN IF EXISTS email_verified_at;/);
    assert.match(sql, /--\s+DELETE FROM schema_migrations WHERE version = '028_password_sessions';/);
  });
});

// --- Concorrência (achado do Argos no #92): a troca acontece NO MEIO do
// pedido. Com a hora de assinatura (código antigo), a sessão nova saía
// viva; com a versão da senha, nasce recusada.
describe('troca de senha no meio do pedido (banco simulado)', { concurrency: 1 }, () => {
  const c = { hash: null, hashNovo: null, trocaMs: null, trocarApos: null, inscricoes: 0 };
  const SENHA_VELHA = 'senha-velha-teste';
  function trocar() {
    c.hash = c.hashNovo;
    c.trocaMs = Date.now();
    c.trocarApos = null;
  }
  function handleC(sql, params = []) {
    if (sql === AUTH_USER_SQL) {
      const linha = { rows: [{ ok: 1, password_changed_ms: c.trocaMs === null ? null : String(c.trocaMs) }] };
      if (c.trocarApos === 'auth') trocar(); // a troca entra logo depois do auth deste pedido
      return linha;
    }
    const t = norm(sql);
    if (/^SELECT id, username, email, password, bio/.test(t)) {
      assert.ok(t.includes(PASSWORD_VERSION_SQL), 'o login lê a versão junto com o hash');
      const linha = { rows: [{ id: 7, username: 'ana', email: 'a@exemplo.test', password: c.hash, password_changed_ms: c.trocaMs === null ? null : String(c.trocaMs) }] };
      if (c.trocarApos === 'login-select') trocar(); // troca durante o bcrypt
      return linha;
    }
    if (/^SELECT id, email, password/.test(t)) {
      return { rows: [{ id: 7, email: 'a@exemplo.test', password: c.hash, password_changed_ms: c.trocaMs === null ? null : String(c.trocaMs) }] };
    }
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(t)) return { rows: [] };
    if (/AS password_changed_ms FROM users WHERE id = \$1 FOR SHARE$/.test(t)) {
      return { rows: [{ password_changed_ms: c.trocaMs === null ? null : String(c.trocaMs) }] };
    }
    if (/^INSERT INTO push_subscriptions/.test(t)) { c.inscricoes += 1; return { rows: [] }; }
    if (/^SELECT pg_advisory_xact_lock|^DELETE FROM push_subscriptions WHERE endpoint/.test(t)) return { rows: [] };
    if (/^SELECT username, bio, avatar_url/.test(t)) return { rows: [{ username: 'ana', bio: null, avatar_url: null, adult_confirmed: true }] };
    if (/^SELECT id FROM users WHERE username/.test(t)) return { rows: [] };
    if (/^UPDATE users SET username/.test(t)) return { rows: [{ id: 7, username: 'ana', email: 'a@exemplo.test', bio: null, avatar_url: null, adult_confirmed: true }] };
    return { rows: [], rowCount: 0 };
  }
  const appC = express();
  appC.use(express.json());
  appC.get('/protegida', auth, (req, res) => res.json({ ok: true }));
  appC.use('/api/users', require('../routes/users'));
  appC.use('/api/users', require('../routes/recovery'));
  process.env.NODE_ENV = 'test';
  appC.use('/api/notifications', require('../routes/notifications').router);
  let srv;
  let url;
  async function ir(metodo, caminho, corpo, tk) {
    const headers = { 'Content-Type': 'application/json' };
    if (tk) headers.Authorization = 'Bearer ' + tk;
    const r = await fetch(url + caminho, { method: metodo, headers, body: corpo ? JSON.stringify(corpo) : undefined });
    const bruto = await r.text();
    return { status: r.status, dados: bruto ? JSON.parse(bruto) : {} };
  }

  before(async () => {
    c.hashNovo = await bcrypt.hash('senha-nova-teste', 4);
    mock.method(Pool.prototype, 'query', async (sql, params) => handleC(sql, params));
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handleC(sql, params), release() {} }));
    await new Promise((resolve) => { srv = http.createServer(appC).listen(0, '127.0.0.1', resolve); });
    url = `http://127.0.0.1:${srv.address().port}`;
  });
  after(async () => {
    mock.restoreAll();
    if (srv) await new Promise((resolve) => srv.close(resolve));
  });
  beforeEach(async () => {
    resetAllAttempts();
    c.hash = await bcrypt.hash(SENHA_VELHA, 4);
    c.trocaMs = null;
    c.trocarApos = null;
    c.inscricoes = 0;
  });

  test('negado: /subscribe com sessão antiga durante a troca não regrava a inscrição', async () => {
    const antiga = assinarSessao({ id: 7, username: 'ana' });
    const inscricao = { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/teste', keys: { p256dh: 'chave-p256dh-de-teste', auth: 'chave-auth-de-teste' } } };
    c.trocarApos = 'auth';
    const r = await ir('POST', '/api/notifications/subscribe', inscricao, antiga);
    assert.equal(r.status, 401);
    assert.equal(r.dados.code, 'session_ended');
    assert.equal(c.inscricoes, 0);
    // Sem troca no meio, a inscrição é gravada.
    const nova = assinarSessao({ id: 7, username: 'ana' }, c.trocaMs);
    assert.equal((await ir('POST', '/api/notifications/subscribe', inscricao, nova)).status, 200);
    assert.equal(c.inscricoes, 1);
  });

  test('negado: login com a senha velha durante a troca não deixa sessão viva', async () => {
    c.trocarApos = 'login-select';
    const r = await ir('POST', '/api/users/login', { email: 'a@exemplo.test', password: SENHA_VELHA });
    assert.equal(r.status, 200); // a senha velha ainda valia quando foi lida
    assert.notEqual(c.trocaMs, null);
    assert.equal(JSON.stringify(r.dados).includes('password_changed'), false); // a versão não sai na resposta
    const depois = await ir('GET', '/protegida', null, r.dados.token);
    assert.equal(depois.status, 401);
    assert.equal(depois.dados.code, 'session_ended');
  });

  test('negado: PUT /profile com sessão antiga durante a troca não deixa sessão viva', async () => {
    const antiga = assinarSessao({ id: 7, username: 'ana' });
    c.trocarApos = 'auth';
    const r = await ir('PUT', '/api/users/profile', { username: 'ana' }, antiga);
    assert.equal(r.status, 200);
    assert.ok(r.dados.token);
    assert.equal((await ir('GET', '/protegida', null, r.dados.token)).status, 401);
    assert.equal((await ir('GET', '/protegida', null, antiga)).status, 401);
  });

  test('negado: /recovery-key com sessão antiga durante a troca não leva a chave da senha nova', async () => {
    const antiga = assinarSessao({ id: 7, username: 'ana' });
    c.trocarApos = 'auth';
    const r = await ir('POST', '/api/users/recovery-key', null, antiga);
    assert.equal(r.status, 401);
    assert.equal(r.dados.code, 'session_ended');
    assert.equal(r.dados.key, undefined);
  });

  test('sem troca no meio, os três seguem funcionando', async () => {
    const login = await ir('POST', '/api/users/login', { email: 'a@exemplo.test', password: SENHA_VELHA });
    assert.equal(login.status, 200);
    assert.equal((await ir('GET', '/protegida', null, login.dados.token)).status, 200);
    const perfil = await ir('PUT', '/api/users/profile', { username: 'ana' }, login.dados.token);
    assert.equal((await ir('GET', '/protegida', null, perfil.dados.token)).status, 200);
    const chave = await ir('POST', '/api/users/recovery-key', null, perfil.dados.token);
    assert.equal(chave.status, 200);
    assert.ok(chave.dados.key);
  });

  test('depois de uma troca, o login com a senha nova leva a versão atual e entra', async () => {
    trocar();
    const login = await ir('POST', '/api/users/login', { email: 'a@exemplo.test', password: 'senha-nova-teste' });
    assert.equal(login.status, 200);
    assert.equal(jwt.decode(login.dados.token).pv, c.trocaMs);
    assert.equal((await ir('GET', '/protegida', null, login.dados.token)).status, 200);
  });
});
