// users.last_login_at (migração 022): gravada só quando o login ou o cadastro
// dão certo. Banco simulado, dados inventados, nenhuma senha real.
const { describe, test, mock, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { resetAllAttempts, MAX_WRONG } = require('../lib/password-attempts');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const usersRouter = require('../routes/users');
const app = express();
app.use(express.json());
app.use('/api/users', usersRouter);

const EMAIL = 'leo@exemplo.test';
const SENHA = 'senha-de-teste';
const db = { hash: null, queries: [], failUpdate: false, slowUpdateMs: 0, pending: [], updatesFinished: 0 };

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function handle(sql, params = []) {
  const text = normalize(sql);
  db.queries.push({ text, params });
  if (/FROM users WHERE email = \$1$/.test(text)) {
    return {
      rows: params[0] === EMAIL
        ? [{ id: 7, username: 'Leo Exemplo', email: EMAIL, password: db.hash, adult_confirmed: true }]
        : []
    };
  }
  if (/^UPDATE users SET last_login_at/.test(text)) {
    const finish = (resolve, reject) => {
      if (db.failUpdate) {
        const err = new Error('coluna não existe');
        err.code = '42703';
        reject(err);
        return;
      }
      db.updatesFinished += 1;
      resolve({ rows: [], rowCount: 1 });
    };
    if (db.slowUpdateMs > 0) {
      const pending = new Promise((resolve, reject) => {
        setTimeout(() => finish(resolve, reject), db.slowUpdateMs);
      });
      db.pending.push(pending);
      return pending;
    }
    if (db.failUpdate) {
      const err = new Error('coluna não existe');
      err.code = '42703';
      throw err;
    }
    db.updatesFinished += 1;
    return { rows: [], rowCount: 1 };
  }
  if (/^INSERT INTO users/i.test(text)) {
    return {
      rows: [{
        id: 8, username: params[0], email: params[1], bio: null, avatar_url: null,
        created_at: '2026-12-05T10:00:00Z', updated_at: '2026-12-05T10:00:00Z', adult_confirmed: true,
        terms_version: params[3], terms_accepted_at: 'agora', privacy_version: params[4], privacy_accepted_at: 'agora'
      }],
      rowCount: 1
    };
  }
  throw new Error(`consulta inesperada: ${text.slice(0, 80)}`);
}

let server;
let baseUrl;

async function post(route, body) {
  const response = await fetch(`${baseUrl}/api/users/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const raw = await response.text();
  return { status: response.status, body: raw ? JSON.parse(raw) : {} };
}

const login = (senha) => post('login', { email: EMAIL, password: senha });
const cadastro = () => post('register', {
  username: 'Duo Exemplo', email: 'duo@exemplo.test', password: SENHA,
  birth_date: '1990-01-01', terms_version: 'beta-4', privacy_version: 'beta-4'
});
const updates = () => db.queries.filter(q => /^UPDATE users SET last_login_at/.test(q.text));

describe('last_login_at: hora do login e do cadastro', { concurrency: 1 }, () => {
  before(async () => {
    db.hash = await bcrypt.hash(SENHA, 4);
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(console, 'error', () => {});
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
    resetAllAttempts();
    db.queries = [];
    db.failUpdate = false;
    db.slowUpdateMs = 0;
    db.pending = [];
    db.updatesFinished = 0;
  });

  afterEach(async () => {
    await Promise.allSettled(db.pending);
  });

  test('login certo grava só a hora, para a conta do login', async () => {
    const res = await login(SENHA);
    assert.equal(res.status, 200);
    const feitos = updates();
    assert.equal(feitos.length, 1);
    assert.equal(feitos[0].text, 'UPDATE users SET last_login_at = NOW() WHERE id = $1');
    assert.deepEqual(feitos[0].params, [7]);
    // não mexe em senha, hash nem updated_at
    assert.doesNotMatch(feitos[0].text, /password|updated_at/i);
  });

  test('login com senha errada, e-mail desconhecido ou conta travada não grava', async () => {
    assert.equal((await login('errada')).status, 401);
    assert.equal((await post('login', { email: 'ninguem@exemplo.test', password: SENHA })).status, 401);
    assert.equal(updates().length, 0);

    for (let i = 0; i < MAX_WRONG; i += 1) await login('errada');
    assert.equal((await login(SENHA)).status, 429);
    assert.equal(updates().length, 0);
  });

  test('o token e a resposta do login seguem iguais (sem last_login_at)', async () => {
    const res = await login(SENHA);
    assert.deepEqual(Object.keys(jwt.decode(res.body.token)).sort(), ['exp', 'iat', 'iat_ms', 'userId', 'username']);
    assert.equal(JSON.stringify(res.body).includes('last_login'), false);
  });

  test('sem a migração 022 (coluna não existe) o login entra do mesmo jeito', async () => {
    db.failUpdate = true;
    const res = await login(SENHA);
    assert.equal(res.status, 200);
    assert.ok(res.body.token);
  });

  test('cadastro certo grava a hora, depois de criar a conta', async () => {
    const res = await cadastro();
    assert.equal(res.status, 201);
    const textos = db.queries.map(q => q.text);
    const insert = textos.findIndex(t => /^INSERT INTO users/i.test(t));
    const update = textos.findIndex(t => /^UPDATE users SET last_login_at/.test(t));
    assert.ok(insert >= 0 && update > insert);
    assert.deepEqual(updates()[0].params, [8]);
    assert.equal(JSON.stringify(res.body).includes('last_login'), false);
  });

  test('sem a migração 022 o cadastro também cria a conta', async () => {
    db.failUpdate = true;
    const res = await cadastro();
    assert.equal(res.status, 201);
    assert.ok(res.body.token);
  });

  test('login e cadastro respondem sem esperar a gravação da hora', async () => {
    db.slowUpdateMs = 3000;

    const tLogin = Date.now();
    const loginRes = await login(SENHA);
    const loginMs = Date.now() - tLogin;
    assert.equal(loginRes.status, 200);
    assert.ok(loginRes.body.token);
    assert.equal(db.updatesFinished, 0);
    assert.ok(loginMs < 1000, `login demorou ${loginMs}ms; a gravação leva 3s`);

    const tCadastro = Date.now();
    const cadastroRes = await cadastro();
    const cadastroMs = Date.now() - tCadastro;
    assert.equal(cadastroRes.status, 201);
    assert.ok(cadastroRes.body.token);
    assert.equal(db.updatesFinished, 0);
    assert.ok(cadastroMs < 2000, `cadastro demorou ${cadastroMs}ms; a gravação leva 3s`);

    await Promise.all(db.pending);
    assert.equal(db.updatesFinished, 2);
    assert.equal(updates().length, 2);
  });

  test('cadastro recusado (sem aceite) não grava hora', async () => {
    const res = await post('register', { username: 'Duo Exemplo', email: 'duo@exemplo.test', password: SENHA, birth_date: '1990-01-01' });
    assert.notEqual(res.status, 201);
    assert.equal(updates().length, 0);
  });
});

describe('migração 022: leitura do SQL', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '022_user_last_login.sql'), 'utf8');
  const code = sql.replace(/--[^\n]*/g, '');

  test('só acrescenta uma coluna vazia: sem DROP, UPDATE, DELETE nem DEFAULT/NOT NULL', () => {
    assert.match(code, /ALTER TABLE users\s+ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;/);
    assert.doesNotMatch(code, /DROP\s+(COLUMN|TABLE|INDEX)|\bUPDATE\b|\bDELETE\b|\bTRUNCATE\b|\bDEFAULT\b|NOT NULL/i);
    assert.match(code, /^\s*BEGIN;/m);
    assert.match(code, /COMMIT;\s*$/);
    assert.match(code, /'022_user_last_login'/);
  });

  test('vem depois da 021 e traz o caminho de volta', () => {
    const numeros = fs.readdirSync(path.join(__dirname, '..', 'migrations')).map(n => n.slice(0, 3)).sort();
    assert.ok(numeros.includes('021') && numeros.includes('022'));
    assert.match(sql, /DROP COLUMN IF EXISTS last_login_at/);
  });

  test('SET LOCAL lock_timeout de 3s no começo da transação', () => {
    assert.match(code, /BEGIN;\s*SET LOCAL lock_timeout = '3s';/);
  });
});
