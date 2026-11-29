// Conta antiga confirma 18+ em Ajustes, na rota de perfil que já existe.
// A data de nascimento serve só para conferir a idade: não é gravada nem
// logada. Banco simulado, sem segredo e sem banco real.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { todayAtLatestZone } = require('../lib/adult-age');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const usersRouter = require('../routes/users');

const app = express();
app.use(express.json());
app.use('/api/users', usersRouter);

const db = { queries: [], user: null };
const token = jwt.sign({ userId: 7, username: 'antigo' }, process.env.JWT_SECRET);

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function handle(sql, params = []) {
  const text = normalize(sql);
  db.queries.push({ text, params });

  if (/^SELECT id FROM users WHERE username/i.test(text)) return { rows: [] };

  if (/^SELECT username, bio, avatar_url,/i.test(text)) {
    return { rows: [db.user] };
  }

  if (/^UPDATE users SET username/i.test(text)) {
    db.user = {
      username: params[0],
      bio: params[1],
      avatar_url: params[2],
      adult_confirmed: params[3] === true && db.user.adult_confirmed !== true
        ? true
        : db.user.adult_confirmed
    };
    return {
      rows: [{
        id: 7,
        username: params[0],
        email: 'antigo@exemplo.test',
        bio: db.user.bio,
        avatar_url: db.user.avatar_url,
        created_at: '2026-01-01T10:00:00Z',
        updated_at: '2026-11-29T10:00:00Z',
        adult_confirmed: db.user.adult_confirmed
      }]
    };
  }

  return { rows: [] };
}

function yearsAgo(years, deltaDays = 0) {
  const t = todayAtLatestZone();
  const d = new Date(Date.UTC(t.y - years, t.m - 1, t.d + deltaDays));
  return d.toISOString().slice(0, 10);
}

let server;
let baseUrl;

async function request(body) {
  const response = await fetch(`${baseUrl}/api/users/profile`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  const raw = await response.text();
  return { status: response.status, body: raw ? JSON.parse(raw) : {} };
}

function updateQuery() {
  return db.queries.find((q) => /^UPDATE users SET username/i.test(q.text));
}

function birthReachedDb(value) {
  return db.queries.some((q) => q.text.includes(value) || q.params.some((p) => String(p).includes(value)));
}

describe('perfil: confirmação de idade de conta antiga', { concurrency: 1 }, () => {
  before(async () => {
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
    db.queries = [];
    db.user = { username: 'antigo', bio: 'Minha bio', avatar_url: 'https://exemplo.test/eu.png', adult_confirmed: false };
  });

  test('conta antiga confirma 18+ sem gravar a data e sem apagar bio nem foto', async () => {
    const birth = yearsAgo(30);
    const res = await request({ username: 'antigo', birth_date: birth });
    assert.equal(res.status, 200);
    assert.equal(res.body.user.adult_confirmed, true);
    assert.ok(res.body.token);
    const update = updateQuery();
    assert.match(update.text, /adult_confirmed_at/);
    assert.match(update.text, /COALESCE\(adult_confirmed_at, NOW\(\)\)/);
    assert.equal(update.params[1], 'Minha bio');
    assert.equal(update.params[2], 'https://exemplo.test/eu.png');
    assert.equal(update.params[3], true);
    assert.equal(birthReachedDb(birth), false, 'a data não chega ao banco');
    assert.equal(JSON.stringify(res.body).includes(birth), false);
  });

  test('menor de 18 recebe 403 e nada é gravado', async () => {
    const res = await request({ username: 'antigo', birth_date: yearsAgo(18, 1) });
    assert.equal(res.status, 403);
    assert.equal(res.body.under_age, true);
    assert.equal(updateQuery(), undefined);
  });

  test('data inválida recebe 400 e nada é gravado', async () => {
    const res = await request({ username: 'antigo', birth_date: '31/02/1990' });
    assert.equal(res.status, 400);
    assert.equal(updateQuery(), undefined);
  });

  test('sem data, conta ainda não confirmada segue sem confirmação', async () => {
    const res = await request({ username: 'antigo' });
    assert.equal(res.status, 200);
    assert.equal(res.body.user.adult_confirmed, false);
    assert.equal(updateQuery().params[3], false);
  });

  test('quem já confirmou segue confirmado mesmo sem enviar data', async () => {
    db.user.adult_confirmed = true;
    const res = await request({ username: 'antigo' });
    assert.equal(res.status, 200);
    assert.equal(res.body.user.adult_confirmed, true);
    assert.equal(updateQuery().params[3], true);
  });

  test('sem username no pedido, o nome do banco é mantido', async () => {
    const res = await request({ birth_date: yearsAgo(30) });
    assert.equal(res.status, 200);
    assert.equal(updateQuery().params[0], 'antigo');
    assert.equal(res.body.user.username, 'antigo');
  });
});
