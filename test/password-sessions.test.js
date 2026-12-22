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
  AUTH_USER_SQL, assinarSessao, horaDaSessaoMs, sessaoAnteriorATroca
} = require('../lib/password-sessions');

const TROCA = Date.UTC(2026, 11, 22, 12, 0, 0, 500); // 12:00:00.500 UTC

describe('sessaoAnteriorATroca: o segundo do iat', () => {
  const sessao = (ms, comMs = true) => ({ iat: Math.floor(ms / 1000), ...(comMs ? { iat_ms: ms } : {}) });

  test('senha nunca trocada (vazio ou 028 ausente): nada muda', () => {
    for (const vazio of [null, undefined, '']) {
      assert.equal(sessaoAnteriorATroca(sessao(TROCA - 86400000), vazio), false);
    }
  });

  test('negado: sessão de antes da troca, com ms, no mesmo segundo', () => {
    assert.equal(sessaoAnteriorATroca(sessao(TROCA - 1), TROCA), true);
    assert.equal(sessaoAnteriorATroca(sessao(TROCA - 400), TROCA), true);
  });

  test('sessão de depois da troca, no mesmo segundo, passa (com ms)', () => {
    assert.equal(sessaoAnteriorATroca(sessao(TROCA), TROCA), false);
    assert.equal(sessaoAnteriorATroca(sessao(TROCA + 1), TROCA), false);
  });

  test('negado: sessão sem ms (antiga) no mesmo segundo da troca, antes ou depois', () => {
    assert.equal(sessaoAnteriorATroca(sessao(TROCA - 1, false), TROCA), true);
    assert.equal(sessaoAnteriorATroca(sessao(TROCA + 499, false), TROCA), true);
  });

  test('sessão sem ms só passa se o segundo inteiro for depois da troca', () => {
    assert.equal(sessaoAnteriorATroca(sessao(TROCA + 500, false), TROCA), false); // 12:00:01
    // Troca no segundo exato: iat igual = pode ter saído no mesmo ms; fecha.
    const redondo = Date.UTC(2026, 11, 22, 12, 0, 0, 0);
    assert.equal(sessaoAnteriorATroca({ iat: redondo / 1000 }, redondo), true);
    assert.equal(sessaoAnteriorATroca({ iat: redondo / 1000 + 1 }, redondo), false);
  });

  test('negado: iat_ms de outro segundo é ignorado e vale só o iat', () => {
    const forjado = { iat: Math.floor((TROCA - 5000) / 1000), iat_ms: TROCA + 60000 };
    assert.deepEqual(horaDaSessaoMs(forjado), { ms: forjado.iat * 1000, exato: false });
    assert.equal(sessaoAnteriorATroca(forjado, TROCA), true);
  });

  test('negado: sem iat ou com troca ilegível, fecha', () => {
    assert.equal(sessaoAnteriorATroca({ userId: 1 }, TROCA), true);
    assert.equal(sessaoAnteriorATroca({ iat: 'x' }, TROCA), true);
    assert.equal(sessaoAnteriorATroca(sessao(TROCA + 9000), 'abc'), true);
  });

  test('o pg devolve bigint como texto: funciona igual', () => {
    assert.equal(sessaoAnteriorATroca(sessao(TROCA - 1), String(TROCA)), true);
    assert.equal(sessaoAnteriorATroca(sessao(TROCA + 1), String(TROCA)), false);
  });
});

describe('assinarSessao', () => {
  test('iat_ms e iat do mesmo instante, validade de 30 dias', () => {
    const agora = TROCA + 123;
    const dados = jwt.decode(assinarSessao({ id: 3, username: 'ana' }, agora));
    assert.equal(dados.iat_ms, agora);
    assert.equal(dados.iat, Math.floor(agora / 1000));
    assert.equal(dados.exp - dados.iat, 30 * 86400);
    assert.deepEqual(Object.keys(dados).sort(), ['exp', 'iat', 'iat_ms', 'userId', 'username']);
  });

  test('a consulta do login não quebra sem a 028 (to_jsonb) e não traz a senha', () => {
    assert.match(AUTH_USER_SQL, /to_jsonb\(users\) ->> 'password_changed_at'/);
    assert.match(AUTH_USER_SQL, /WHERE id = \$1/);
    assert.doesNotMatch(AUTH_USER_SQL, /password[^_]|password$/);
  });
});

// --- middleware/auth.js e /recover com banco simulado ---

const estado = { id: 7, email: 'pessoa@exemplo.test', hash: null, trocaMs: null, existe: true };
const falha = { auth: null, update: null };
let updates = [];

function handle(sql, params = []) {
  if (sql === AUTH_USER_SQL) {
    if (falha.auth) throw falha.auth;
    if (!estado.existe || Number(params[0]) !== estado.id) return { rows: [] };
    return { rows: [{ ok: 1, password_changed_ms: estado.trocaMs === null ? null : String(estado.trocaMs) }] };
  }
  const texto = String(sql).replace(/\s+/g, ' ').trim();
  if (/^SELECT id, email, password FROM users WHERE id = \$1$/.test(texto)) {
    return { rows: [{ id: estado.id, email: estado.email, password: estado.hash }] };
  }
  if (/^UPDATE users SET password = \$1/.test(texto)) {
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
    const antes = assinarSessao({ id: 7, username: 'a' }, Date.now() - 60000);
    estado.trocaMs = Date.now() - 1000;
    const r = await pedir('GET', '/protegida', null, antes);
    assert.equal(r.status, 401);
    assert.equal(r.dados.code, 'session_ended');
    assert.equal(r.dados.error, 'Sessão encerrada. Entre de novo.');
  });

  test('sessão nova, de depois da troca, entra', async () => {
    estado.trocaMs = Date.now() - 1000;
    const r = await pedir('GET', '/protegida', null, assinarSessao({ id: 7, username: 'a' }));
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
    const antes = assinarSessao({ id: 7, username: 'a' }, Date.now() - 5000);
    assert.equal((await pedir('GET', '/protegida', null, antes)).status, 200);

    const chave = emitir({ id: 7, email: estado.email, password: estado.hash });
    const inicio = Date.now();
    const r = await pedir('POST', '/api/users/recover', { email: estado.email, key: chave, password: 'senha-nova-segura' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.dados, { ok: true }); // sem token: a tela pede para entrar de novo
    assert.equal(updates.length, 1);
    assert.match(updates[0].texto, /password_changed_at = \$4/);
    assert.ok(updates[0].params[3] instanceof Date);
    assert.ok(estado.trocaMs >= inicio && estado.trocaMs <= Date.now());

    const depois = await pedir('GET', '/protegida', null, antes);
    assert.equal(depois.status, 401);
    assert.equal(depois.dados.code, 'session_ended');
    // Quem entra de novo, com a senha nova, recebe sessão que vale.
    assert.equal((await pedir('GET', '/protegida', null, assinarSessao({ id: 7, username: 'a' }))).status, 200);
  });

  test('sem a 028 (42703 no UPDATE): troca a senha como antes, sem a hora', async () => {
    falha.update = erro('42703');
    const chave = emitir({ id: 7, email: estado.email, password: estado.hash });
    const r = await pedir('POST', '/api/users/recover', { email: estado.email, key: chave, password: 'senha-nova-segura' });
    assert.equal(r.status, 200);
    assert.equal(updates.length, 2);
    assert.doesNotMatch(updates[1].texto, /password_changed_at/);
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
