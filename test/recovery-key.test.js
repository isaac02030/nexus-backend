// Recuperação por chave: sem banco real, sem e-mail e sem segredo de verdade.
// Confere que a chave não é token de sessão, que a troca funciona uma vez
// e que a chave antiga morre junto com o hash da senha.
process.env.JWT_SECRET = 'teste-apenas-local';

const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { resetAllAttempts } = require('../lib/password-attempts');
const { ler } = require('../lib/recovery-key');

const app = express();
app.use(express.json());
app.use('/api/users', require('../routes/users'));
app.use('/api/users', require('../routes/recovery'));

const EMAIL = 'pessoa@exemplo.test';
const OUTRO = 'outra@exemplo.test';
const SENHA = 'senha-antiga';
const NOVA = 'senha-nova-segura';
const OUTRA = ['outra', 'senha', '123'].join('-');
const estado = { hash: null, id: 7, email: EMAIL };
const SESSAO = jwt.sign({ userId: estado.id }, process.env.JWT_SECRET, { expiresIn: '1h' });

function handle(sql, params = []) {
  const texto = String(sql).replace(/\s+/g, ' ').trim();
  if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(texto) || texto === 'DELETE FROM push_subscriptions WHERE user_id = $1') return { rows: [] };
  if (/^SELECT id, email, password(, floor\(.* AS password_changed_ms)? FROM users WHERE id = \$1$/.test(texto)) {
    if (Number(params[0]) !== estado.id) return { rows: [] };
    return { rows: [{ id: estado.id, email: estado.email, password: estado.hash }] };
  }
  if (/^(WITH troca AS \()?UPDATE users SET password = \$1/.test(texto)) {
    // Só troca se o hash ainda for o da chave, como no UPDATE de produção.
    if (Number(params[1]) !== estado.id || params[2] !== estado.hash) return { rows: [] };
    estado.hash = params[0];
    return { rows: [{ id: params[1] }] };
  }
  throw new Error(`consulta inesperada: ${texto.slice(0, 90)}`);
}

let server;
let baseUrl;

async function pedir(caminho, corpo, token) {
  const cabecalhos = { 'Content-Type': 'application/json' };
  if (token) cabecalhos.Authorization = 'Bearer ' + token;
  const resposta = await fetch(baseUrl + caminho, {
    method: 'POST',
    headers: cabecalhos,
    body: JSON.stringify(corpo || {})
  });
  const bruto = await resposta.text();
  return {
    status: resposta.status,
    retryAfter: resposta.headers.get('retry-after'),
    dados: bruto ? JSON.parse(bruto) : {}
  };
}

describe('recuperação de senha por chave', { concurrency: 1 }, () => {
  before(async () => {
    estado.hash = await bcrypt.hash(SENHA, 4);
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    await new Promise((resolve) => {
      server = http.createServer(app).listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(async () => {
    resetAllAttempts();
    estado.hash = await bcrypt.hash(SENHA, 4);
  });

  test('a chave só sai com sessão e não serve como token de sessão', async () => {
    const semSessao = await pedir('/api/users/recovery-key', null);
    assert.equal(semSessao.status, 401);

    const comSessao = await pedir('/api/users/recovery-key', null, SESSAO);
    assert.equal(comSessao.status, 200);
    assert.equal(comSessao.dados.days, 90);
    assert.equal(typeof comSessao.dados.key, 'string');
    const dado = ler(comSessao.dados.key);
    assert.equal(dado.email, EMAIL);
    assert.equal(dado.userId, estado.id);
    assert.throws(() => jwt.verify(comSessao.dados.key, process.env.JWT_SECRET));
  });

  test('a troca certa funciona e a chave antiga deixa de servir', async () => {
    const gerada = await pedir('/api/users/recovery-key', null, SESSAO);
    const chave = gerada.dados.key;

    const troca = await pedir('/api/users/recover', { email: EMAIL, key: chave, password: NOVA });
    assert.equal(troca.status, 200);
    assert.equal(troca.dados.ok, true);
    assert.equal(await bcrypt.compare(NOVA, estado.hash), true);

    const deNovo = await pedir('/api/users/recover', { email: EMAIL, key: chave, password: OUTRA });
    assert.equal(deNovo.status, 400);
    assert.equal(deNovo.dados.code, 'invalid_recovery_key');
    assert.equal(await bcrypt.compare(NOVA, estado.hash), true);
  });

  test('chave de outro e-mail não troca e trava na quinta tentativa', async () => {
    const gerada = await pedir('/api/users/recovery-key', null, SESSAO);
    const chave = gerada.dados.key;
    const antes = estado.hash;

    for (let i = 1; i < 5; i += 1) {
      const res = await pedir('/api/users/recover', { email: OUTRO, key: chave, password: NOVA });
      assert.equal(res.status, 400, `tentativa ${i}`);
      assert.equal(res.dados.code, 'invalid_recovery_key');
    }
    const quinta = await pedir('/api/users/recover', { email: OUTRO, key: chave, password: NOVA });
    assert.equal(quinta.status, 429);
    assert.equal(quinta.dados.code, 'too_many_attempts');
    assert.ok(Number(quinta.retryAfter) > 0);
    assert.equal(estado.hash, antes);
  });

  test('senha curta, senha igual e chave inválida não mudam nada', async () => {
    const gerada = await pedir('/api/users/recovery-key', null, SESSAO);
    const chave = gerada.dados.key;
    const antes = estado.hash;

    const curta = await pedir('/api/users/recover', { email: EMAIL, key: chave, password: '12345' });
    assert.equal(curta.status, 400);
    assert.equal(curta.dados.error, 'Password deve ter pelo menos 6 caracteres.');

    const igual = await pedir('/api/users/recover', { email: EMAIL, key: chave, password: SENHA });
    assert.equal(igual.status, 400);
    assert.equal(igual.dados.code, 'same_password');

    const longa = await pedir('/api/users/recover', { email: EMAIL, key: chave, password: 'x'.repeat(201) });
    assert.equal(longa.status, 400);
    assert.equal(longa.dados.error, 'Password deve ter no máximo 200 caracteres.');

    const falsa = await pedir('/api/users/recover', { email: EMAIL, key: 'abc.def.ghi', password: NOVA });
    assert.equal(falsa.status, 400);
    assert.equal(falsa.dados.code, 'invalid_recovery_key');
    assert.equal(estado.hash, antes);
  });
});
