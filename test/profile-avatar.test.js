// Desenho do perfil (migração 029): só 8 chaves ou vazio, nunca URL.
// Sem banco real e sem segredo de verdade.
process.env.JWT_SECRET = 'teste-apenas-local';

const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { AVATAR_KEYS, avatarSql, cleanAvatar, parseAvatarBody } = require('../lib/avatars');
const { publicMission } = require('../lib/mission-public');

const ROOT = path.join(__dirname, '..');
const ler = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('as 8 chaves', () => {
  test('são as da especificação, nesta ordem', () => {
    assert.deepEqual([...AVATAR_KEYS], ['gato', 'barco', 'xicara', 'bicicleta', 'regador', 'pipa', 'cacto', 'peixe']);
  });

  test('o corpo aceita só as 8, null ou vazio', () => {
    for (const k of AVATAR_KEYS) assert.deepEqual(parseAvatarBody({ avatar: k }), { ok: true, avatar: k });
    assert.deepEqual(parseAvatarBody({ avatar: null }), { ok: true, avatar: null });
    assert.deepEqual(parseAvatarBody({ avatar: '' }), { ok: true, avatar: null });
  });

  test('negado: URL, foto, maiúscula, número, lista, objeto, corpo sem avatar', () => {
    for (const v of ['https://exemplo.test/gato.png', 'data:image/png;base64,AAAA', 'Gato', ' gato', 'gato ',
      'cachorro', 7, true, ['gato'], { k: 'gato' }]) {
      assert.deepEqual(parseAvatarBody({ avatar: v }), { ok: false }, JSON.stringify(v));
    }
    assert.deepEqual(parseAvatarBody({}), { ok: false });
    assert.deepEqual(parseAvatarBody({ avatar_url: 'gato' }), { ok: false });
    assert.deepEqual(parseAvatarBody(null), { ok: false });
  });

  test('cleanAvatar só deixa passar chave conhecida', () => {
    assert.equal(cleanAvatar('pipa'), 'pipa');
    for (const v of [null, undefined, '', 'http://x', 'PIPA', 3]) assert.equal(cleanAvatar(v), null);
  });

  test('avatarSql só aceita alias simples', () => {
    assert.equal(avatarSql('u2'), "(to_jsonb(u2) ->> 'avatar_key')");
    assert.throws(() => avatarSql('u; DROP TABLE users'));
  });
});

describe('onde o desenho sai (consultas)', () => {
  const com = ler('routes/communities.js');
  const mis = ler('routes/missions.js');

  test('posts, destaques, comentários e ranking leem o desenho junto do nome', () => {
    assert.equal((com.match(/u\.username, \$\{avatarSql\('u'\)\} AS avatar/g) || []).length, 2); // /:slug e /posts
    assert.match(com, /cp\.created_at, u\.username,\s+\$\{avatarSql\('u'\)\} AS avatar,\s+COUNT\(s\.id\)/); // destaques
    assert.match(com, /GROUP BY cp\.id, u\.username, \$\{avatarSql\('u'\)\}/);
    assert.match(com, /cc\.user_id, u\.username,\s+\$\{avatarSql\('u'\)\} AS avatar/); // comentários
    assert.match(com, /GROUP BY cm\.id, cm\.user_id, cm\.created_at, u\.username, \$\{avatarSql\('u'\)\}/); // ranking
  });

  test('a conversa e o placar (GET /api/missions e /:id) levam o desenho do par', () => {
    assert.match(mis, /\$\{avatarSql\('u1'\)\} AS user_avatar/);
    assert.equal((mis.match(/\$\{avatarSql\('u2'\)\} AS partner_avatar/g) || []).length, 2);
    const pub = publicMission({ id: 1, user_avatar: 'gato', partner_avatar: null, partner_contact: 'x' });
    assert.deepEqual(pub, { id: 1, user_avatar: 'gato', partner_avatar: null });
  });

  test('negado: nenhuma consulta nova devolve user_id de outra pessoa nem avatar_url', () => {
    assert.doesNotMatch(com, /avatar_url/);
    assert.doesNotMatch(mis, /avatar_url/);
    assert.doesNotMatch(ler('lib/avatars.js'), /avatar_url\b(?! nem)/);
  });
});

// --- rotas com banco simulado ---
const estado = { avatar: null, falha: null, updates: [] };

function handle(sql, params = []) {
  const texto = String(sql).replace(/\s+/g, ' ').trim();
  if (/^UPDATE users SET avatar_key = \$1/.test(texto)) {
    estado.updates.push(params);
    if (estado.falha) throw estado.falha;
    if (Number(params[1]) !== 7) return { rows: [] };
    estado.avatar = params[0];
    return { rows: [{ avatar_key: params[0] }] };
  }
  if (/^SELECT id, username, email, bio, avatar_url/.test(texto)) {
    assert.match(texto, /\(to_jsonb\(users\) ->> 'avatar_key'\) AS avatar/);
    return { rows: [{ id: 7, username: 'ana', email: 'a@exemplo.test', bio: null, avatar_url: null, avatar: estado.avatar }] };
  }
  throw new Error('consulta inesperada: ' + texto.slice(0, 80));
}

const app = express();
app.use(express.json());
app.use('/api/users', require('../routes/users'));

let server;
let baseUrl;
const token = (id = 7) => jwt.sign({ userId: id, username: 'ana' }, process.env.JWT_SECRET, { expiresIn: '1h' });

async function pedir(metodo, caminho, corpo, tk) {
  const headers = { 'Content-Type': 'application/json' };
  if (tk) headers.Authorization = 'Bearer ' + tk;
  const r = await fetch(baseUrl + caminho, { method: metodo, headers, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
  const bruto = await r.text();
  return { status: r.status, dados: bruto ? JSON.parse(bruto) : {} };
}

describe('PUT /api/users/me/avatar e GET /me', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    estado.avatar = null;
    estado.falha = null;
    estado.updates = [];
  });

  test('negado: sem login, 401 e nada gravado', async () => {
    const r = await pedir('PUT', '/api/users/me/avatar', { avatar: 'gato' });
    assert.equal(r.status, 401);
    assert.equal(estado.updates.length, 0);
  });

  test('salva uma das 8 e devolve só o desenho', async () => {
    const r = await pedir('PUT', '/api/users/me/avatar', { avatar: 'cacto' }, token());
    assert.equal(r.status, 200);
    assert.deepEqual(r.dados, { avatar: 'cacto' });
    assert.deepEqual(estado.updates, [['cacto', 7]]);
  });

  test('negado: o id vem do token, nunca do corpo', async () => {
    const r = await pedir('PUT', '/api/users/me/avatar', { avatar: 'pipa', userId: 99, user_id: 99 }, token());
    assert.equal(r.status, 200);
    assert.deepEqual(estado.updates, [['pipa', 7]]);
  });

  test('null ou vazio tira o desenho', async () => {
    estado.avatar = 'gato';
    for (const v of [null, '']) {
      const r = await pedir('PUT', '/api/users/me/avatar', { avatar: v }, token());
      assert.equal(r.status, 200);
      assert.deepEqual(r.dados, { avatar: null });
    }
    assert.equal(estado.avatar, null);
  });

  test('negado: URL ou chave desconhecida = 400 calmo e nada gravado', async () => {
    for (const v of ['https://exemplo.test/eu.jpg', 'cachorro', 5]) {
      const r = await pedir('PUT', '/api/users/me/avatar', { avatar: v }, token());
      assert.equal(r.status, 400);
      assert.deepEqual(r.dados, { error: 'Escolha um dos desenhos da lista.', code: 'invalid_avatar' });
    }
    const semCampo = await pedir('PUT', '/api/users/me/avatar', { avatar_url: 'https://exemplo.test/eu.jpg' }, token());
    assert.equal(semCampo.status, 400);
    assert.equal(estado.updates.length, 0);
  });

  test('sem a 029 (42703): 503 calmo', async () => {
    estado.falha = Object.assign(new Error('x'), { code: '42703' });
    const r = await pedir('PUT', '/api/users/me/avatar', { avatar: 'gato' }, token());
    assert.equal(r.status, 503);
    assert.deepEqual(r.dados, { error: 'Não deu para salvar. O desenho anterior continua.', code: 'avatar_unavailable' });
  });

  test('negado: o CHECK do banco recusa (23514) = 400; outro erro = 500 calmo', async () => {
    estado.falha = Object.assign(new Error('x'), { code: '23514' });
    assert.equal((await pedir('PUT', '/api/users/me/avatar', { avatar: 'gato' }, token())).status, 400);
    estado.falha = Object.assign(new Error('x'), { code: 'ECONNRESET' });
    const r = await pedir('PUT', '/api/users/me/avatar', { avatar: 'gato' }, token());
    assert.equal(r.status, 500);
    assert.equal(r.dados.error, 'Não deu para salvar. O desenho anterior continua.');
  });

  test('Meus dados (GET /me) mostra o desenho; chave estranha sai null', async () => {
    estado.avatar = 'peixe';
    let r = await pedir('GET', '/api/users/me', undefined, token());
    assert.equal(r.status, 200);
    assert.equal(r.dados.user.avatar, 'peixe');
    estado.avatar = 'https://exemplo.test/x.png';
    r = await pedir('GET', '/api/users/me', undefined, token());
    assert.equal(r.dados.user.avatar, null);
  });
});

describe('migração 029', () => {
  const sql = ler('migrations/029_profile_avatar.sql');
  const corpo = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');

  test('só acrescenta uma coluna vazia, com CHECK das 8 chaves', () => {
    assert.match(corpo, /ADD COLUMN IF NOT EXISTS avatar_key TEXT/);
    assert.match(corpo, /CHECK \(\s*avatar_key IN \('gato', 'barco', 'xicara', 'bicicleta', 'regador', 'pipa', 'cacto', 'peixe'\)\s*\)/);
    assert.doesNotMatch(corpo, /\b(DROP|UPDATE|DELETE|DEFAULT|NOT NULL|TRUNCATE)\b/i);
  });

  test('lock_timeout, schema_migrations e caminho de volta', () => {
    assert.match(corpo, /BEGIN;\s*SET LOCAL lock_timeout = '3s';/);
    assert.match(corpo, /VALUES \('029_profile_avatar'\)\s*ON CONFLICT \(version\) DO NOTHING;\s*COMMIT;/);
    assert.match(sql, /--\s+ALTER TABLE users DROP COLUMN IF EXISTS avatar_key;/);
    assert.match(sql, /--\s+DELETE FROM schema_migrations WHERE version = '029_profile_avatar';/);
  });
});
