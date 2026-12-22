// Confirmar e-mail (senha por e-mail, PR 2). Envio FALSO: nenhum e-mail
// real, nenhuma chave real. Banco simulado.
process.env.JWT_SECRET = 'teste-apenas-local';

const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { sendEmail, RESEND_URL, DEFAULT_FROM } = require('../lib/email');
const { emitirToken, lerToken, mesmoEmail, VALIDADE_MIN } = require('../lib/email-token');
const { verifyEmailMessage, FRASES, VERIFY_PAGE } = require('../lib/email-templates');
const limits = require('../lib/email-limits');
const { emitir: emitirChaveRecuperacao } = require('../lib/recovery-key');
const { assinarSessao } = require('../lib/password-sessions');

const CHAVE_FALSA = 're_chave_falsa_de_teste';
const EMAIL = 'pessoa@exemplo.test';

function respostaFalsa(status) {
  return { ok: status >= 200 && status < 300, status, json: async () => ({}), text: async () => '' };
}

describe('lib/email (Resend por fetch, envio falso)', () => {
  test('sem RESEND_API_KEY: não chama nada', async () => {
    let chamou = false;
    const r = await sendEmail({ to: EMAIL, subject: 's', html: 'h', text: 't' }, { env: {}, fetchImpl: async () => { chamou = true; } });
    assert.deepEqual(r, { ok: false, reason: 'not_configured' });
    assert.equal(chamou, false);
  });

  test('chamada certa: URL, Bearer, JSON com from padrão, to, subject, html e text, sem rastreio', async () => {
    let pedido;
    const r = await sendEmail({ to: EMAIL, subject: 'Assunto', html: '<p>h</p>', text: 't' }, {
      env: { RESEND_API_KEY: CHAVE_FALSA },
      fetchImpl: async (url, opts) => { pedido = { url, opts }; return respostaFalsa(200); }
    });
    assert.deepEqual(r, { ok: true });
    assert.equal(pedido.url, RESEND_URL);
    assert.equal(RESEND_URL, 'https://api.resend.com/emails');
    assert.equal(pedido.opts.method, 'POST');
    assert.equal(pedido.opts.headers.Authorization, 'Bearer ' + CHAVE_FALSA);
    assert.equal(pedido.opts.headers['Content-Type'], 'application/json');
    assert.ok(pedido.opts.signal);
    const corpo = JSON.parse(pedido.opts.body);
    assert.deepEqual(Object.keys(corpo).sort(), ['from', 'html', 'subject', 'text', 'to']);
    assert.equal(corpo.from, DEFAULT_FROM);
    assert.equal(DEFAULT_FROM, 'Nexus <ola@mail.nexusnew.lol>');
    assert.deepEqual(corpo.to, [EMAIL]);
  });

  test('EMAIL_FROM troca o remetente', async () => {
    let corpo;
    await sendEmail({ to: EMAIL, subject: 's', html: 'h', text: 't' }, {
      env: { RESEND_API_KEY: CHAVE_FALSA, EMAIL_FROM: 'Outro <x@exemplo.test>' },
      fetchImpl: async (u, o) => { corpo = JSON.parse(o.body); return respostaFalsa(200); }
    });
    assert.equal(corpo.from, 'Outro <x@exemplo.test>');
  });

  test('negado: Resend fora do ar, limite do Resend, tempo esgotado e rede: falha sem lançar, log só com o motivo', async (t) => {
    const logs = [];
    t.mock.method(console, 'warn', (...a) => logs.push(a.join(' ')));
    t.mock.method(console, 'error', (...a) => logs.push(a.join(' ')));
    t.mock.method(console, 'log', (...a) => logs.push(a.join(' ')));
    const env = { RESEND_API_KEY: CHAVE_FALSA };
    const base = { to: EMAIL, subject: 'segredo-assunto', html: 'link-secreto', text: 'link-secreto' };
    assert.deepEqual(await sendEmail(base, { env, fetchImpl: async () => respostaFalsa(500) }), { ok: false, reason: 'http_500' });
    assert.deepEqual(await sendEmail(base, { env, fetchImpl: async () => respostaFalsa(429) }), { ok: false, reason: 'http_429' });
    const pendurado = (u, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(o.signal.reason)));
    assert.deepEqual(await sendEmail(base, { env, fetchImpl: pendurado, timeoutMs: 20 }), { ok: false, reason: 'timeout' });
    assert.deepEqual(await sendEmail(base, { env, fetchImpl: async () => { throw new TypeError('fetch failed'); } }), { ok: false, reason: 'network' });
    assert.equal(logs.length, 4);
    for (const l of logs) {
      assert.doesNotMatch(l, /pessoa@|exemplo|segredo|link-secreto|re_chave/);
    }
  });
});

describe('token de confirmação', () => {
  const pessoa = { id: 7, email: EMAIL };

  test('vale para a pessoa e o e-mail do momento; o e-mail não viaja no token', () => {
    const tk = emitirToken(pessoa);
    const dado = lerToken(tk);
    assert.equal(dado.userId, 7);
    assert.equal(mesmoEmail(dado, EMAIL), true);
    assert.equal(mesmoEmail(dado, '  Pessoa@Exemplo.TEST '), true);
    const claro = Buffer.from(tk.split('.')[1], 'base64url').toString();
    assert.doesNotMatch(claro, /pessoa|exemplo/);
    assert.equal(jwt.decode(tk).exp - jwt.decode(tk).iat, VALIDADE_MIN * 60);
    assert.equal(VALIDADE_MIN, 30);
  });

  test('negado: e-mail trocado', () => {
    assert.equal(mesmoEmail(lerToken(emitirToken(pessoa)), 'outro@exemplo.test'), false);
  });

  test('negado: vencido (31 min depois)', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 22, 12, 0, 0) });
    const tk = emitirToken(pessoa);
    t.mock.timers.setTime(Date.UTC(2026, 11, 22, 12, 31, 0));
    assert.equal(lerToken(tk), null);
  });

  test('negado: adulterado, de outra finalidade, sessão, chave de recuperação, segredo da sessão', () => {
    const tk = emitirToken(pessoa);
    const [h, p, s] = tk.split('.');
    const corpo = JSON.parse(Buffer.from(p, 'base64url').toString());
    corpo.userId = 8;
    assert.equal(lerToken([h, Buffer.from(JSON.stringify(corpo)).toString('base64url'), s].join('.')), null);
    assert.equal(lerToken(tk.slice(0, -2) + (tk.endsWith('A') ? 'BB' : 'AA')), null);
    assert.equal(lerToken(assinarSessao({ id: 7, username: 'a' })), null);
    assert.equal(lerToken(emitirChaveRecuperacao({ id: 7, email: EMAIL, password: '$2a$10$abcdefghijkl' })), null);
    assert.equal(lerToken(jwt.sign({ userId: 7, em: 'x'.repeat(22), tipo: 'confirmar-email' }, process.env.JWT_SECRET)), null);
    for (const v of ['', null, 7, 'x'.repeat(2000), {}]) assert.equal(lerToken(v), null);
  });
});

describe('texto do e-mail', () => {
  test('frases, link com o token depois do #, HTML simples e texto puro', () => {
    const m = verifyEmailMessage('abc.def.ghi');
    assert.equal(m.subject, 'Confirme seu e-mail no Nexus');
    assert.equal(VERIFY_PAGE, 'https://nexusnew.lol/nexus-v2/confirmar-email.html');
    assert.ok(m.text.includes(VERIFY_PAGE + '#t=abc.def.ghi'));
    assert.ok(m.html.includes('href="' + VERIFY_PAGE + '#t=abc.def.ghi"'));
    for (const f of Object.values(FRASES)) assert.ok(m.text.includes(f) || m.html.includes(f) || f === FRASES.assunto, f);
    assert.doesNotMatch(m.html, /<img|<script|\?t=/i);
    assert.doesNotMatch(m.text, /<|>/);
  });
});

describe('limites (memória)', () => {
  beforeEach(() => limits.resetForTests());

  test('por pessoa: 3 por hora; recusado não gasta', () => {
    const t0 = Date.UTC(2026, 11, 22, 10);
    for (let i = 0; i < 3; i += 1) assert.equal(limits.consumeSend(1, `ip${i}`, null, t0).ok, true);
    const r = limits.consumeSend(1, 'ip9', null, t0);
    assert.equal(r.ok, false);
    assert.equal(r.scope, 'person');
    assert.ok(r.retryAfter > 0);
    assert.equal(limits.consumeSend(1, 'ip9', null, t0 + 60 * 60 * 1000).ok, true);
  });

  test('por pessoa: 6 por dia', () => {
    const t0 = Date.UTC(2026, 11, 22, 1);
    let ok = 0;
    for (let h = 0; h < 10; h += 1) if (limits.consumeSend(1, `ip${h}`, null, t0 + h * 61 * 60 * 1000).ok) ok += 1;
    assert.ok(ok <= 6);
  });

  test('por IP: 10 por hora', () => {
    const t0 = Date.UTC(2026, 11, 22, 10);
    for (let i = 0; i < 10; i += 1) assert.equal(limits.consumeSend(100 + i, 'mesmo-ip', null, t0).ok, true);
    assert.equal(limits.consumeSend(200, 'mesmo-ip', null, t0).scope, 'ip');
  });

  test('cota diária do confirmar: 50 (dos 80; 30 ficam para o esqueci), zera no dia UTC seguinte', () => {
    assert.ok(limits.DAILY_TOTAL < 100);
    assert.deepEqual(limits.DAILY_SHARE, { confirmar: 50, esqueci: 30 });
    assert.equal(limits.DAILY_SHARE.confirmar + limits.DAILY_SHARE.esqueci, limits.DAILY_TOTAL);
    const t0 = Date.UTC(2026, 11, 22, 10);
    for (let i = 0; i < 50; i += 1) assert.equal(limits.consumeSend(1000 + i, `ip-${i}`, `p${i}@exemplo.test`, t0).ok, true);
    const r = limits.consumeSend(5000, 'ip-novo', null, t0);
    assert.equal(r.scope, 'daily');
    assert.equal(r.retryAfter, 14 * 3600);
    assert.equal(limits.consumeSend(5000, 'ip-novo', null, Date.UTC(2026, 11, 23, 0, 0, 1)).ok, true);
  });

  test('por destinatário: o mesmo endereço em contas diferentes (maiúsculas, espaços) conta junto', () => {
    const t0 = Date.UTC(2026, 11, 22, 10);
    assert.equal(limits.consumeSend(1, 'a', 'vitima@exemplo.test', t0).ok, true);
    assert.equal(limits.consumeSend(2, 'b', ' VITIMA@Exemplo.test ', t0).ok, true);
    assert.equal(limits.consumeSend(3, 'c', 'Vitima@exemplo.TEST', t0).ok, true);
    const r = limits.consumeSend(4, 'd', 'vitima@exemplo.test', t0);
    assert.equal(r.ok, false);
    assert.equal(r.scope, 'recipient');
    assert.equal(limits.consumeSend(4, 'd', 'outra@exemplo.test', t0).ok, true);
  });

  test('o destinatário fica só como resumo, nunca em claro', () => {
    const k = limits.recipientKey(' Vitima@Exemplo.test');
    assert.equal(k, limits.recipientKey('vitima@exemplo.test'));
    assert.doesNotMatch(k, /vitima|exemplo|@/);
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib', 'email-limits.js'), 'utf8');
    assert.match(src, /`rh:\$\{r\}`/);
  });

  test('IP: no Railway vale o X-Real-IP; fora dele, só a conexão; X-Forwarded-For forjado é sempre ignorado', () => {
    const railway = { RAILWAY_ENVIRONMENT_ID: 'id-falso' };
    const req = (headers) => ({ headers, socket: { remoteAddress: '10.0.0.5' } });
    assert.equal(limits.clientIp(req({ 'x-real-ip': '198.51.100.7' }), railway), '198.51.100.7');
    assert.equal(limits.clientIp(req({ 'x-forwarded-for': '203.0.113.1, 203.0.113.2' }), railway), '10.0.0.5');
    assert.equal(limits.clientIp(req({ 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '1.1.1.1' }), {}), '10.0.0.5');
    assert.equal(limits.clientIp(req({ 'x-forwarded-for': '203.0.113.9' }), {}), '10.0.0.5');
    assert.equal(limits.clientIp(req({ 'x-real-ip': 'nao é ip; drop' }), railway), '10.0.0.5');
  });
});

// ---------- rotas, com banco e envio falsos ----------
const estado = { email: EMAIL, verificado: false, temColuna: true, existe: true, falhaBanco: null, updates: [] };
let enviados = [];
let respostaResend = 200;

function handle(sql, params = []) {
  const t = String(sql).replace(/\s+/g, ' ').trim();
  if (estado.falhaBanco) throw estado.falhaBanco;
  if (estado.falhaLeitura && /^SELECT id, email,/.test(String(sql).replace(/\s+/g, ' ').trim())) throw estado.falhaLeitura;
  if (/^SELECT id, email, \(to_jsonb\(users\) \? 'email_verified_at'\) AS has_column/.test(t)) {
    if (!estado.existe || Number(params[0]) !== 7) return { rows: [] };
    return { rows: [{ id: 7, email: estado.email, has_column: estado.temColuna, verified: estado.verificado }] };
  }
  if (/^UPDATE users SET email_verified_at = COALESCE\(email_verified_at, NOW\(\)\) WHERE id = \$1 AND email = \$2/.test(t)) {
    estado.updates.push(params);
    if (Number(params[0]) !== 7 || params[1] !== estado.email) return { rows: [] };
    estado.verificado = true;
    return { rows: [{ id: 7 }] };
  }
  throw new Error('consulta inesperada: ' + t.slice(0, 80));
}

const app = express();
app.use(express.json());
app.use('/api/users', require('../routes/email-verification'));
let server;
let baseUrl;
const fetchReal = globalThis.fetch;

async function pedir(caminho, corpo, tk, ip) {
  const headers = { 'Content-Type': 'application/json' };
  if (tk) headers.Authorization = 'Bearer ' + tk;
  if (ip) headers['X-Forwarded-For'] = ip;
  const r = await fetchReal(baseUrl + caminho, { method: 'POST', headers, body: JSON.stringify(corpo || {}) });
  const bruto = await r.text();
  return { status: r.status, retryAfter: r.headers.get('retry-after'), dados: bruto ? JSON.parse(bruto) : {} };
}

function tokenDoEmail() {
  const ultimo = enviados[enviados.length - 1];
  const m = /#t=([A-Za-z0-9_.%-]+)/.exec(ultimo.text);
  return decodeURIComponent(m[1]);
}

describe('rotas de confirmar e-mail (envio falso)', { concurrency: 1 }, () => {
  const logs = [];
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    // Envio falso: só o Resend passa por aqui; o resto vai para o fetch real (servidor local).
    mock.method(globalThis, 'fetch', async (url, opts) => {
      if (url === RESEND_URL) {
        enviados.push(JSON.parse(opts.body));
        if (respostaResend === 'pendura') return new Promise((_, rej) => opts.signal.addEventListener('abort', () => rej(opts.signal.reason)));
        return respostaFalsa(respostaResend);
      }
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
    for (const l of logs) assert.doesNotMatch(l, /pessoa@|exemplo\.test|#t=|re_chave|eyJ/);
  });
  beforeEach(() => {
    limits.resetForTests();
    process.env.RESEND_API_KEY = CHAVE_FALSA;
    Object.assign(estado, { email: EMAIL, verificado: false, temColuna: true, existe: true, falhaBanco: null, falhaLeitura: null, updates: [] });
    enviados = [];
    respostaResend = 200;
  });
  const sessao = () => assinarSessao({ id: 7, username: 'ana' });

  test('negado: sem login, 401 e nada enviado', async () => {
    const r = await pedir('/api/users/email/verify-request');
    assert.equal(r.status, 401);
    assert.equal(enviados.length, 0);
  });

  test('negado: sem RESEND_API_KEY, 503 e nada enviado', async () => {
    delete process.env.RESEND_API_KEY;
    const r = await pedir('/api/users/email/verify-request', {}, sessao());
    assert.equal(r.status, 503);
    assert.equal(r.dados.code, 'email_unavailable');
    assert.equal(enviados.length, 0);
  });

  test('envia para o e-mail da conta, com o token depois do #; confirmar grava; repetir dá a mesma resposta', async () => {
    const r = await pedir('/api/users/email/verify-request', {}, sessao());
    assert.equal(r.status, 200);
    assert.deepEqual(r.dados, { sent: true, email_verified: false });
    assert.equal(enviados.length, 1);
    assert.deepEqual(enviados[0].to, [EMAIL]);
    assert.equal(enviados[0].subject, FRASES.assunto);
    const tk = tokenDoEmail();
    const c1 = await pedir('/api/users/email/verify', { token: tk }, sessao());
    assert.equal(c1.status, 200);
    assert.deepEqual(c1.dados, { email_verified: true });
    assert.deepEqual(estado.updates[0], [7, EMAIL]);
    const c2 = await pedir('/api/users/email/verify', { token: tk }, sessao());
    assert.deepEqual([c2.status, c2.dados], [200, { email_verified: true }]);
  });

  test('já confirmado: não envia de novo', async () => {
    estado.verificado = true;
    const r = await pedir('/api/users/email/verify-request', {}, sessao());
    assert.deepEqual([r.status, r.dados], [200, { sent: false, email_verified: true }]);
    assert.equal(enviados.length, 0);
  });

  test('negado: Resend fora do ar (500) ou com a cota do dia cheia (429): 503 calmo', async () => {
    for (const status of [500, 429]) {
      respostaResend = status;
      const r = await pedir('/api/users/email/verify-request', {}, sessao());
      assert.equal(r.status, 503, String(status));
      assert.deepEqual(r.dados, { error: 'Não deu para enviar o e-mail agora. Tente de novo mais tarde.', code: 'email_unavailable' });
    }
  });

  test('negado: limite por pessoa estourado: 429 com Retry-After e nada enviado', async () => {
    for (let i = 0; i < 3; i += 1) assert.equal((await pedir('/api/users/email/verify-request', {}, sessao(), `10.0.0.${i}`)).status, 200);
    const r = await pedir('/api/users/email/verify-request', {}, sessao(), '10.0.0.9');
    assert.equal(r.status, 429);
    assert.equal(r.dados.code, 'too_many_requests');
    assert.ok(Number(r.retryAfter) > 0);
    assert.equal(enviados.length, 3);
  });

  test('negado: sem a 028, 503 e nada enviado', async () => {
    estado.temColuna = false;
    const r = await pedir('/api/users/email/verify-request', {}, sessao());
    assert.equal(r.status, 503);
    assert.equal(enviados.length, 0);
  });

  test('negado: e-mail trocado depois do envio: o link não confirma', async () => {
    await pedir('/api/users/email/verify-request', {}, sessao());
    const tk = tokenDoEmail();
    estado.email = 'novo@exemplo.test';
    const r = await pedir('/api/users/email/verify', { token: tk }, sessao());
    assert.deepEqual([r.status, r.dados.code], [400, 'invalid_token']);
    assert.equal(estado.verificado, false);
    assert.equal(estado.updates.length, 0);
  });

  test('negado: vencido, adulterado, de outra finalidade, de outra pessoa, conta apagada: a mesma resposta', async () => {
    const respostas = [];
    respostas.push(await pedir('/api/users/email/verify', { token: jwt.sign({ userId: 7, em: 'x', tipo: 'confirmar-email' }, 'outro') }, sessao()));
    respostas.push(await pedir('/api/users/email/verify', { token: emitirChaveRecuperacao({ id: 7, email: EMAIL, password: '$2a$10$abcdefghijkl' }) }, sessao()));
    respostas.push(await pedir('/api/users/email/verify', { token: sessao() }, sessao()));
    respostas.push(await pedir('/api/users/email/verify', { token: emitirToken({ id: 8, email: 'outra@exemplo.test' }) }, sessao())); // outra pessoa (não existe aqui)
    respostas.push(await pedir('/api/users/email/verify', { token: emitirToken({ id: 7, email: 'outra@exemplo.test' }) }, sessao())); // pessoa 7, e-mail de outra
    respostas.push(await pedir('/api/users/email/verify', {}, sessao()));
    estado.existe = false;
    respostas.push(await pedir('/api/users/email/verify', { token: emitirToken({ id: 7, email: EMAIL }) }, sessao()));
    for (const r of respostas) assert.deepEqual([r.status, r.dados], [400, { error: 'Este link não vale mais. Peça um novo em Ajustes.', code: 'invalid_token' }]);
    assert.equal(estado.verificado, false);
  });

  test('negado: o estranho que recebeu o link por engano não confirma a conta alheia', async () => {
    // A conta 7 digitou o e-mail do estranho; o link chega para ele.
    await pedir('/api/users/email/verify-request', {}, sessao());
    const tk = tokenDoEmail();
    // Sem sessão: 401 com código próprio, nada gravado.
    const semSessao = await pedir('/api/users/email/verify', { token: tk });
    assert.deepEqual([semSessao.status, semSessao.dados], [401, { error: 'Entre na sua conta para confirmar o e-mail.', code: 'login_to_verify' }]);
    // Com a sessão da conta dele (8): a mesma resposta de link inválido.
    const doEstranho = await pedir('/api/users/email/verify', { token: tk }, assinarSessao({ id: 8, username: 'estranho' }));
    assert.deepEqual([doEstranho.status, doEstranho.dados.code], [400, 'invalid_token']);
    // Sessão estragada: o auth de sempre.
    const estragada = await pedir('/api/users/email/verify', { token: tk }, 'nao-e-token');
    assert.deepEqual([estragada.status, estragada.dados.code], [401, 'session_ended']);
    assert.equal(estado.verificado, false);
    assert.equal(estado.updates.length, 0);
    // Só a dona da conta, com a própria sessão, confirma.
    assert.equal((await pedir('/api/users/email/verify', { token: tk }, sessao())).status, 200);
  });

  test('negado: confirmar também tem limite por IP (30 por hora)', async () => {
    let ultimo;
    for (let i = 0; i < 31; i += 1) ultimo = await pedir('/api/users/email/verify', { token: 'x' }, null, '9.9.9.9');
    assert.equal(ultimo.status, 429);
  });

  test('banco fora ao confirmar: 503 calmo', async () => {
    const tk = emitirToken({ id: 7, email: EMAIL });
    const sess = sessao();
    // O auth passa (consulta própria); o erro vem na leitura do e-mail.
    estado.falhaLeitura = Object.assign(new Error('x'), { code: 'ECONNREFUSED' });
    const r = await pedir('/api/users/email/verify', { token: tk }, sess);
    assert.deepEqual([r.status, r.dados.code], [503, 'verify_unavailable']);
  });
});
