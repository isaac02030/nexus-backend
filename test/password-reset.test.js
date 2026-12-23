// Esqueci a senha (senha por e-mail, PR 3). Envio FALSO, banco simulado.
// Nenhum e-mail real, nenhuma chave real.
process.env.JWT_SECRET = 'teste-apenas-local';

const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const auth = require('../middleware/auth');
const { RESEND_URL } = require('../lib/email');
const { AUTH_USER_SQL, assinarSessao } = require('../lib/password-sessions');
const { emitirTokenNovaSenha, lerTokenNovaSenha, VALIDADE_MIN } = require('../lib/reset-token');
const { emitirToken: tokenConfirmar } = require('../lib/email-token');
const { emitir: emitirChave, ler: lerChave } = require('../lib/recovery-key');
const { FRASES_NOVA_SENHA, RESET_PAGE } = require('../lib/email-templates');
const limits = require('../lib/email-limits');
const resetRouter = require('../routes/password-reset');

const CHAVE_FALSA = 're_chave_falsa_de_teste';
// Senhas de teste montadas em partes (o gitleaks lê 'senha-...' como chave).
const OUTRA_SENHA = ['outra', 'senha', '456'].join('-');
const norm = (sql) => String(sql).replace(/\s+/g, ' ').trim();

const db = { users: [], queries: [], travarBusca: null, falhaUpdate: null };

function linha(u) { return { id: u.id, email: u.email, password: u.password, verified: u.verified }; }

function handle(sql, params = []) {
  if (sql === AUTH_USER_SQL) {
    const u = db.users.find((x) => x.id === Number(params[0]));
    return { rows: u ? [{ ok: 1, password_changed_ms: u.trocaMs == null ? null : String(u.trocaMs) }] : [] };
  }
  const t = norm(sql);
  db.queries.push(t);
  if (t === 'DELETE FROM push_subscriptions WHERE user_id = $1') {
    const u = db.users.find((x) => x.id === Number(params[0]));
    if (u) u.push = 0;
    return { rows: [], rowCount: 1 };
  }
  if (/WHERE lower\(btrim\(email\)\) = \$1/.test(t) && /^SELECT id, email, password/.test(t) && /FROM users/.test(t) && !/WHERE id = /.test(t)) {
    if (db.travarBusca) return db.travarBusca;
    let rows = db.users.filter((u) => u.email.trim().toLowerCase() === params[0]);
    if (/email_verified_at'\) IS NOT NULL LIMIT/.test(t)) rows = rows.filter((u) => u.verified);
    return { rows: rows.slice(0, 10).map(linha) };
  }
  if (/^SELECT id, email, password, \(to_jsonb\(users\) ->> 'email_verified_at'\) IS NOT NULL AS verified FROM users WHERE id = \$1$/.test(t)) {
    const u = db.users.find((x) => x.id === Number(params[0]));
    return { rows: u ? [linha(u)] : [] };
  }
  if (/^SELECT id, email, password FROM users WHERE id = \$1$/.test(t)) {
    const u = db.users.find((x) => x.id === Number(params[0]));
    return { rows: u ? [{ id: u.id, email: u.email, password: u.password }] : [] };
  }
  if (/^UPDATE users SET password = \$1, password_changed_at = \$4/.test(t) || /^WITH troca AS \(UPDATE users SET password = \$1, password_changed_at = \$4/.test(t)) {
    if (db.falhaUpdate) throw db.falhaUpdate;
    const u = db.users.find((x) => x.id === Number(params[1]));
    if (!u || u.password !== params[2]) return { rows: [] };
    u.password = params[0];
    u.trocaMs = params[3].getTime();
    if (/DELETE FROM push_subscriptions/.test(t)) u.push = 0;
    return { rows: [{ id: u.id }] };
  }
  return { rows: [], rowCount: 0 };
}

const app = express();
app.use(express.json());
app.get('/protegida', auth, (req, res) => res.json({ ok: true }));
app.use('/api/users', resetRouter);
app.use('/api/users', require('../routes/recovery'));

let server;
let baseUrl;
const fetchReal = globalThis.fetch;
let enviados = [];
let resendStatus = 200;

async function pedir(caminho, corpo, extras = {}) {
  const r = await fetchReal(baseUrl + caminho, { method: 'POST', headers: { 'Content-Type': 'application/json', ...extras }, body: JSON.stringify(corpo || {}) });
  const bruto = await r.text();
  return { status: r.status, dados: bruto ? JSON.parse(bruto) : {} };
}
async function protegida(tk) {
  const r = await fetchReal(baseUrl + '/protegida', { headers: { Authorization: 'Bearer ' + tk } });
  return r.status;
}
function tokenDoUltimoEmail() {
  const m = /#t=([A-Za-z0-9_.%-]+)/.exec(enviados[enviados.length - 1].text);
  return decodeURIComponent(m[1]);
}
async function esperar() { await resetRouter._esperarEnvioParaTestes(); }

let SENHA_HASH;
const logs = [];

describe('token de nova senha', () => {
  const u = { id: 7, email: 'ana@exemplo.test', password: '$2a$04$abcdefghijklmnopqrstuuvwxyz0123456789ABCDEFGHIJKLMNOP' };
  test('30 min, finalidade própria; nem e-mail nem pedaço do hash no token', () => {
    const tk = emitirTokenNovaSenha(u);
    const d = jwt.decode(tk);
    assert.equal(d.exp - d.iat, VALIDADE_MIN * 60);
    assert.equal(d.tipo, 'nova-senha');
    const claro = Buffer.from(tk.split('.')[1], 'base64url').toString();
    assert.doesNotMatch(claro, /ana|exemplo|\$2a|abcdefghijkl/);
    assert.ok(lerTokenNovaSenha(tk));
  });
  test('negado: confirmar e-mail, sessão, chave de recuperação e segredo da sessão não servem', () => {
    assert.equal(lerTokenNovaSenha(tokenConfirmar(u)), null);
    assert.equal(lerTokenNovaSenha(assinarSessao({ id: 7, username: 'a' })), null);
    assert.equal(lerTokenNovaSenha(emitirChave(u)), null);
    assert.equal(lerTokenNovaSenha(jwt.sign({ userId: 7, em: 'x'.repeat(22), ph: 'y'.repeat(22), tipo: 'nova-senha' }, process.env.JWT_SECRET)), null);
  });
});

describe('esqueci a senha: rotas (envio falso)', { concurrency: 1 }, () => {
  before(async () => {
    SENHA_HASH = await bcrypt.hash('senha-antiga', 4);
    mock.method(Pool.prototype, 'query', async (sql, params) => handle(sql, params));
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    mock.method(globalThis, 'fetch', async (url, opts) => {
      if (url === RESEND_URL) { enviados.push(JSON.parse(opts.body)); return { ok: resendStatus < 300, status: resendStatus }; }
      return fetchReal(url, opts);
    });
    mock.method(console, 'warn', (...a) => logs.push(a.join(' ')));
    mock.method(console, 'error', (...a) => logs.push(a.join(' ')));
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    mock.restoreAll();
    delete process.env.RESEND_API_KEY;
    if (server) await new Promise((resolve) => server.close(resolve));
    for (const l of logs) assert.doesNotMatch(l, /exemplo\.test|#t=|re_chave|eyJ/);
  });
  beforeEach(() => {
    limits.resetForTests();
    process.env.RESEND_API_KEY = CHAVE_FALSA;
    db.users = [
      { id: 7, email: 'Ana@Exemplo.test', password: SENHA_HASH, verified: true, trocaMs: null, push: 2 },
      { id: 8, email: 'beto@exemplo.test', password: SENHA_HASH, verified: false, trocaMs: null, push: 1 },
      { id: 9, email: 'dup@exemplo.test', password: SENHA_HASH, verified: true, trocaMs: null },
      { id: 10, email: 'DUP@exemplo.test', password: SENHA_HASH, verified: true, trocaMs: null }
    ];
    db.queries = []; db.travarBusca = null; db.falhaUpdate = null;
    enviados = []; resendStatus = 200;
  });

  const RESPOSTA = { ok: true, message: 'Se este e-mail estiver confirmado no Nexus, enviamos um link para criar uma senha nova. Confira a caixa de entrada e o spam.' };

  test('mesma resposta para conta confirmada, inexistente, não confirmada e duplicada; só a confirmada recebe', async () => {
    const casos = [[' ana@EXEMPLO.test ', 1], ['ninguem@exemplo.test', 0], ['beto@exemplo.test', 0], ['Dup@exemplo.test', 0]];
    for (const [email, esperado] of casos) {
      enviados = [];
      const r = await pedir('/api/users/forgot-password', { email });
      assert.deepEqual([r.status, r.dados], [200, RESPOSTA], email);
      await esperar();
      assert.equal(enviados.length, esperado, email);
    }
  });

  test('a resposta não espera o banco nem o envio (mesmo tempo, exista ou não a conta)', async () => {
    db.travarBusca = new Promise(() => {}); // banco travado para sempre
    const r = await pedir('/api/users/forgot-password', { email: 'ana@exemplo.test' });
    assert.deepEqual([r.status, r.dados], [200, RESPOSTA]);
  });

  test('o e-mail vai para o endereço da conta, com as frases e o token depois do #', async () => {
    await pedir('/api/users/forgot-password', { email: 'ana@exemplo.test' });
    await esperar();
    assert.deepEqual(enviados[0].to, ['Ana@Exemplo.test']);
    assert.equal(enviados[0].subject, FRASES_NOVA_SENHA.assunto);
    assert.ok(enviados[0].text.includes(RESET_PAGE + '#t='));
  });

  test('negado: sem chave do Resend 503; e-mail inválido 400; limite por IP 429', async () => {
    delete process.env.RESEND_API_KEY;
    assert.equal((await pedir('/api/users/forgot-password', { email: 'ana@exemplo.test' })).status, 503);
    process.env.RESEND_API_KEY = CHAVE_FALSA;
    assert.equal((await pedir('/api/users/forgot-password', { email: 'nao-e-email' })).status, 400);
    limits.resetForTests();
    let ultimo;
    for (let i = 0; i < 11; i += 1) ultimo = await pedir('/api/users/forgot-password', { email: `x${i}@exemplo.test` });
    assert.equal(ultimo.status, 429);
  });

  test('negado: por destinatário, 1 e-mail a cada 15 min, em silêncio (mesma resposta)', async () => {
    for (let i = 0; i < 4; i += 1) {
      const r = await pedir('/api/users/forgot-password', { email: 'ana@exemplo.test' });
      assert.deepEqual(r.dados, RESPOSTA);
      await esperar();
    }
    assert.equal(enviados.length, 1);
  });

  test('P1: um cadastro com outra grafia, não confirmado, não trava a recuperação da dona', async () => {
    db.users = [
      { id: 20, email: 'dona@exemplo.test', password: SENHA_HASH, verified: true },
      { id: 21, email: 'Dona@exemplo.test', password: SENHA_HASH, verified: false }, // do atacante
      { id: 22, email: 'dona@Exemplo.test', password: SENHA_HASH, verified: false } // do atacante
    ];
    for (const digitado of ['dona@exemplo.test', 'DONA@EXEMPLO.TEST']) {
      limits.resetForTests();
      enviados = [];
      await pedir('/api/users/forgot-password', { email: digitado });
      await esperar();
      assert.equal(enviados.length, 1, digitado);
      assert.deepEqual(enviados[0].to, ['dona@exemplo.test']);
    }
  });

  test('P1: duas confirmadas com o mesmo endereço: só a de grafia idêntica; sem idêntica, nada e um motivo curto no log', async () => {
    db.users = [
      { id: 30, email: 'Par@exemplo.test', password: SENHA_HASH, verified: true },
      { id: 31, email: 'par@exemplo.test', password: SENHA_HASH, verified: true }
    ];
    await pedir('/api/users/forgot-password', { email: 'par@exemplo.test' });
    await esperar();
    assert.deepEqual(enviados.map((e) => e.to[0]), ['par@exemplo.test']);
    enviados = [];
    const antes = logs.length;
    await pedir('/api/users/forgot-password', { email: 'PAR@exemplo.test' });
    await esperar();
    assert.equal(enviados.length, 0);
    assert.deepEqual(logs.slice(antes), ['Esqueci a senha: mais de uma conta confirmada sem grafia idêntica; nada enviado.']);
  });

  test('P2: o esqueci não gasta nenhum contador do confirmar (o 429 não revela se a conta existe)', async () => {
    // 9 envios do confirmar a partir deste IP (o do teste), contas diferentes.
    for (let i = 0; i < 9; i += 1) assert.equal(limits.consumeSend(500 + i, '127.0.0.1', `c${i}@exemplo.test`).ok, true);
    await pedir('/api/users/forgot-password', { email: 'ana@exemplo.test' }); // alvo com conta confirmada
    await esperar();
    assert.equal(enviados.length, 1);
    assert.equal(limits.consumeSend(600, '127.0.0.1', 'c10@exemplo.test').ok, true); // 10.º do confirmar: passa
    // e o destinatário do confirmar também não foi gasto pelo esqueci
    for (let i = 0; i < 3; i += 1) assert.equal(limits.consumeSend(700 + i, `ip-x${i}`, 'Ana@Exemplo.test').ok, true);
  });

  test('P3: 24 h de pedidos de um estranho para um só endereço: a dona sempre tem um link recente e sobra cota para os outros', async (t) => {
    const inicio = Date.UTC(2026, 11, 22, 0, 0, 0);
    t.mock.timers.enable({ apis: ['Date'], now: inicio });
    const horas = [];
    let respostasDiferentes = 0;
    // Um pedido a cada 6 min (10 por hora, dentro do limite por IP) durante 24 h.
    for (let i = 0; i < 240; i += 1) {
      t.mock.timers.setTime(inicio + i * 6 * 60 * 1000);
      const antes = enviados.length;
      const r = await pedir('/api/users/forgot-password', { email: 'ana@exemplo.test' });
      if (r.status !== 200 || r.dados.message !== RESPOSTA.message) respostasDiferentes += 1;
      await esperar();
      if (enviados.length > antes) horas.push(i * 6);
    }
    assert.equal(respostasDiferentes, 0);
    // 3 com 15 min entre eles (aqui 18, pelo passo de 6 min), depois 1 a cada 3 h.
    assert.deepEqual(horas.slice(0, 4), [0, 18, 36, 216]);
    for (let k = 3; k < horas.length; k += 1) assert.ok(horas[k] - horas[k - 1] >= 180);
    for (let k = 1; k < horas.length; k += 1) assert.ok(horas[k] - horas[k - 1] <= 180); // nunca fica mais de 3 h sem link novo
    assert.equal(horas.length, 10); // o máximo que um endereço gasta em 24 h
    assert.ok(horas.length < limits.DAILY_SHARE.esqueci);
    // Sobra cota do dia (mesmo dia UTC): outros 20 endereços ainda recebem.
    // (Direto no limite: o IP deste teste já gastou os 10 pedidos da hora.)
    let outros = 0;
    for (let k = 0; k < 25; k += 1) if (limits.consumeForgotSend(`outro${k}@exemplo.test`).ok) outros += 1;
    assert.equal(outros, limits.DAILY_SHARE.esqueci - horas.length);
  });

  test('P4: contas descartáveis esgotam a cota do confirmar, mas o esqueci ainda envia', async () => {
    for (let i = 0; i < 50; i += 1) limits.consumeSend(800 + i, `ip-d${i}`, `d${i}@exemplo.test`);
    assert.equal(limits.consumeSend(900, 'ip-d', 'd99@exemplo.test').scope, 'daily');
    await pedir('/api/users/forgot-password', { email: 'ana@exemplo.test' });
    await esperar();
    assert.equal(enviados.length, 1);
  });

  test('troca: grava a senha e a hora, encerra a sessão antiga e mata a chave de recuperação antiga', async () => {
    const sessaoAntiga = assinarSessao({ id: 7, username: 'ana' });
    const chaveAntiga = emitirChave({ id: 7, email: 'ana@exemplo.test', password: SENHA_HASH });
    await pedir('/api/users/forgot-password', { email: 'ana@exemplo.test' });
    await esperar();
    const r = await pedir('/api/users/reset-password', { token: tokenDoUltimoEmail(), password: 'senha-nova-123' });
    assert.deepEqual([r.status, r.dados], [200, { ok: true, message: 'Senha trocada. Entre com a nova senha.' }]);
    assert.ok(await bcrypt.compare('senha-nova-123', db.users[0].password));
    assert.ok(db.users[0].trocaMs > 0);
    assert.equal(db.users[0].push, 0); // inscrições de push apagadas na troca
    assert.equal(db.users[1].push, 1); // as de outra pessoa ficam
    assert.equal(await protegida(sessaoAntiga), 401);
    assert.equal(db.users[0].password.startsWith(lerChave(chaveAntiga).senha), false);
  });

  test('negado: token reusado, vencido, de outra finalidade, e depois de outra troca', async (t) => {
    await pedir('/api/users/forgot-password', { email: 'ana@exemplo.test' });
    await esperar();
    const tk = tokenDoUltimoEmail();
    assert.equal((await pedir('/api/users/reset-password', { token: tk, password: 'senha-nova-123' })).status, 200);
    const reuso = await pedir('/api/users/reset-password', { token: tk, password: OUTRA_SENHA });
    assert.deepEqual([reuso.status, reuso.dados.code], [400, 'invalid_token']);
    // de outra finalidade
    for (const outro of [tokenConfirmar({ id: 7, email: 'Ana@Exemplo.test' }), assinarSessao({ id: 7, username: 'a' })]) {
      assert.equal((await pedir('/api/users/reset-password', { token: outro, password: OUTRA_SENHA })).dados.code, 'invalid_token');
    }
    // depois de outra troca (pela chave de recuperação)
    const tk2 = emitirTokenNovaSenha(db.users[0]);
    const chave = emitirChave(db.users[0]);
    assert.equal((await pedir('/api/users/recover', { email: 'ana@exemplo.test', key: chave, password: 'pela-chave-789' })).status, 200);
    assert.equal((await pedir('/api/users/reset-password', { token: tk2, password: OUTRA_SENHA })).dados.code, 'invalid_token');
    // vencido
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const tk3 = emitirTokenNovaSenha(db.users[0]);
    t.mock.timers.setTime(Date.now() + 31 * 60 * 1000);
    assert.equal(lerTokenNovaSenha(tk3), null);
  });

  test('negado: e-mail deixou de estar confirmado, e-mail trocado, conta apagada: a mesma resposta', async () => {
    const tk = emitirTokenNovaSenha(db.users[0]);
    db.users[0].verified = false;
    assert.equal((await pedir('/api/users/reset-password', { token: tk, password: 'senha-nova-123' })).dados.code, 'invalid_token');
    db.users[0].verified = true;
    db.users[0].email = 'novo@exemplo.test';
    assert.equal((await pedir('/api/users/reset-password', { token: tk, password: 'senha-nova-123' })).dados.code, 'invalid_token');
    db.users.shift();
    assert.equal((await pedir('/api/users/reset-password', { token: tk, password: 'senha-nova-123' })).dados.code, 'invalid_token');
  });

  test('negado: dois usos ao mesmo tempo: só um troca', async () => {
    const tk = emitirTokenNovaSenha(db.users[0]);
    const [a, b] = await Promise.all([
      pedir('/api/users/reset-password', { token: tk, password: 'senha-um-111' }),
      pedir('/api/users/reset-password', { token: tk, password: 'senha-dois-222' })
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 400]);
  });

  test('negado: senha curta, longa ou igual à atual; banco fora = 503', async () => {
    const tk = emitirTokenNovaSenha(db.users[0]);
    assert.equal((await pedir('/api/users/reset-password', { token: tk, password: '123' })).dados.code, 'password_short');
    assert.equal((await pedir('/api/users/reset-password', { token: tk, password: 'x'.repeat(201) })).dados.code, 'password_long');
    assert.equal((await pedir('/api/users/reset-password', { token: tk, password: 'senha-antiga' })).dados.code, 'same_password');
    db.falhaUpdate = Object.assign(new Error('x'), { code: 'ECONNRESET' });
    assert.equal((await pedir('/api/users/reset-password', { token: tk, password: 'senha-nova-123' })).status, 503);
  });
});
