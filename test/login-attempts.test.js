// Limite de tentativas no login (banco simulado, sem banco real nem segredos).
const { describe, test, mock, before, after, beforeEach } = require('node:test');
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

const EMAIL = 'pessoa@exemplo.test';
const OUTRO_EMAIL = 'outra@exemplo.test';
const SENHA = 'senha-de-teste';
const db = { hash: null, queries: [] };

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function handle(sql, params = []) {
  const text = normalize(sql);
  db.queries.push({ text, params });
  if (/FROM users WHERE email = \$1$/.test(text)) {
    assert.doesNotMatch(text, /SELECT \*/);
    const email = params[0];
    const user = email === EMAIL || email === OUTRO_EMAIL
      ? { id: email === EMAIL ? 7 : 8, username: 'pessoa', email, password: db.hash, adult_confirmed: true }
      : null;
    return { rows: user ? [user] : [] };
  }
  throw new Error(`consulta inesperada: ${text.slice(0, 80)}`);
}

let server;
let baseUrl;

async function request(email, password) {
  const response = await fetch(`${baseUrl}/api/users/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  const raw = await response.text();
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    body: raw ? JSON.parse(raw) : {}
  };
}

describe('limite de tentativas no login', { concurrency: 1 }, () => {
  before(async () => {
    db.hash = await bcrypt.hash(SENHA, 4);
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    await new Promise((resolve) => {
      server = http.createServer(app).listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    resetAllAttempts();
    db.queries = [];
  });

  test('cadastro, login e perfil usam a mesma validade de 30 dias', () => {
    // Desde a migração 028 as três assinam pelo mesmo lugar (assinarSessao).
    const codigo = fs.readFileSync(path.join(__dirname, '..', 'routes', 'users.js'), 'utf8');
    assert.equal((codigo.match(/assinarSessao\(user[,)]/g) || []).length, 3);
    assert.equal(/jwt\.sign\(/.test(codigo), false);
    const sessoes = fs.readFileSync(path.join(__dirname, '..', 'lib', 'password-sessions.js'), 'utf8');
    assert.match(sessoes, /SESSION_TTL = '30d'/);
    assert.equal((sessoes.match(/expiresIn:/g) || []).length, 1);
  });

  test('5 erradas travam: a 5ª já responde 429 com Retry-After', async () => {
    for (let i = 1; i < MAX_WRONG; i += 1) {
      const res = await request(EMAIL, 'errada');
      assert.equal(res.status, 401, `tentativa ${i}`);
      assert.equal(res.body.error, 'Credenciais inválidas.');
    }
    const res = await request(EMAIL, 'errada');
    assert.equal(res.status, 429);
    assert.equal(res.body.code, 'too_many_attempts');
    assert.equal(res.body.error, 'Muitas tentativas com a senha errada. Tente de novo em 15 minutos.');
    assert.ok(Number(res.retryAfter) > 0);
    assert.equal(res.body.token, undefined);
  });

  test('travado nem consulta o banco, mesmo com a senha certa', async () => {
    for (let i = 0; i < MAX_WRONG; i += 1) await request(EMAIL, 'errada');
    const consultas = db.queries.length;
    const res = await request(EMAIL, SENHA);
    assert.equal(res.status, 429);
    assert.equal(db.queries.length, consultas);
    assert.equal(res.body.token, undefined);
  });

  test('a senha certa zera a contagem', async () => {
    for (let i = 0; i < MAX_WRONG - 1; i += 1) await request(EMAIL, 'errada');
    const certo = await request(EMAIL, SENHA);
    assert.equal(certo.status, 200);
    assert.ok(certo.body.token);
    for (let i = 0; i < MAX_WRONG - 1; i += 1) {
      const res = await request(EMAIL, 'errada');
      assert.equal(res.status, 401, `depois do acerto, tentativa ${i + 1}`);
    }
  });

  test('o token dura os 30 dias do ciclo', async () => {
    const res = await request(EMAIL, SENHA);
    assert.equal(res.status, 200);
    const dados = jwt.decode(res.body.token);
    assert.ok(dados && typeof dados.exp === 'number' && typeof dados.iat === 'number');
    assert.equal(Math.round((dados.exp - dados.iat) / 86400), 30);
  });

  test('outra conta não é travada pela primeira', async () => {
    for (let i = 0; i < MAX_WRONG; i += 1) await request(EMAIL, 'errada');
    const outro = await request(OUTRO_EMAIL, SENHA);
    assert.equal(outro.status, 200);
    assert.ok(outro.body.token);
  });

  test('e-mail que não existe também entra na contagem', async () => {
    for (let i = 0; i < MAX_WRONG - 1; i += 1) {
      const res = await request('ninguem@exemplo.test', SENHA);
      assert.equal(res.status, 401);
      assert.equal(res.body.error, 'Credenciais inválidas.');
    }
    const res = await request('ninguem@exemplo.test', SENHA);
    assert.equal(res.status, 429);
  });

  test('variações de caixa não travam a conta original', async () => {
    for (let i = 0; i < MAX_WRONG - 1; i += 1) {
      const res = await request(EMAIL.toUpperCase(), 'errada');
      assert.equal(res.status, 401);
    }
    const quinta = await request(EMAIL.toUpperCase(), 'errada');
    assert.equal(quinta.status, 429);
    const certo = await request(EMAIL, SENHA);
    assert.equal(certo.status, 200);
  });

  test('espaços nas pontas não travam a conta original', async () => {
    for (let i = 0; i < MAX_WRONG; i += 1) {
      const res = await request(`  ${EMAIL}  `, 'errada');
      assert.equal(res.status, i === MAX_WRONG - 1 ? 429 : 401);
    }
    const certo = await request(EMAIL, SENHA);
    assert.equal(certo.status, 200);
  });

  test('a resposta de bloqueio não devolve a senha enviada nem o hash', async () => {
    const tentativa = 'senha-errada-que-nao-deve-voltar';
    for (let i = 0; i < MAX_WRONG; i += 1) await request(EMAIL, tentativa);
    const res = await request(EMAIL, tentativa);
    assert.equal(res.status, 429);
    const texto = JSON.stringify(res.body);
    assert.equal(texto.includes(tentativa), false);
    assert.equal(texto.includes(db.hash), false);
  });

  test('pedidos ao mesmo tempo: nunca mais de 5 recebem 401', async () => {
    const respostas = await Promise.all(
      Array.from({ length: 20 }, () => request(EMAIL, 'errada'))
    );
    const aceitos = respostas.filter((r) => r.status === 401).length;
    assert.ok(aceitos >= 1 && aceitos <= MAX_WRONG, `aceitos=${aceitos}`);
    assert.equal(respostas.filter((r) => r.status === 429).length, 20 - aceitos);
  });

  test('depois de 15 minutos a conta volta a tentar', async () => {
    for (let i = 0; i < MAX_WRONG; i += 1) await request(EMAIL, 'errada');
    const travado = await request(EMAIL, SENHA);
    assert.equal(travado.status, 429);
    const agora = Date.now();
    const relogio = mock.method(Date, 'now', () => agora + 16 * 60 * 1000);
    try {
      const liberado = await request(EMAIL, SENHA);
      assert.equal(liberado.status, 200);
    } finally {
      relogio.mock.restore();
    }
  });
});
