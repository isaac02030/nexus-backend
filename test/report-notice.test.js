// Aviso à equipe de que entrou denúncia: texto fixo, 1 por hora, falha calma.
// Nenhum e-mail sai daqui: o envio é sempre simulado.
const { test, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { sendEmail } = require('../lib/email');
const { sendReportNotice, resetReportNotice, NOTICE_EVERY_MS } = require('../lib/report-notice');

const DESTINO = 'equipe@exemplo.test';
const env = { MODERATION_ALERT_EMAIL: ` ${DESTINO} `, RESEND_API_KEY: 'chave-falsa' };
let enviados;
let agora;
const now = () => agora;
const comResposta = (responder) => (msg, o) => sendEmail(msg, {
  ...o,
  timeoutMs: 20,
  fetchImpl: async (url, init) => { enviados.push(JSON.parse(init.body)); return responder(init); }
});
const ok = comResposta(async () => ({ ok: true, status: 200 }));

beforeEach(() => {
  enviados = [];
  agora = 1000;
  resetReportNotice();
});

test('o e-mail só tem o texto fixo', async () => {
  assert.equal(await sendReportNotice('spam', { env, now, send: ok }), 'sent');
  assert.deepEqual(enviados, [{
    from: 'Nexus <ola@mail.nexusnew.lol>',
    to: [DESTINO],
    subject: 'Nexus: há denúncia na fila',
    html: '<p>Abra a área da equipe.</p>',
    text: 'Abra a área da equipe.'
  }]);
});

test('sem a variável ou sem a chave do Resend: não envia, não quebra e não gasta a hora', async () => {
  for (const vazio of [undefined, '', '   ']) {
    assert.equal(await sendReportNotice('spam', { env: { ...env, MODERATION_ALERT_EMAIL: vazio }, now, send: ok }), 'off');
  }
  assert.equal(await sendReportNotice('spam', { env: { MODERATION_ALERT_EMAIL: DESTINO }, now, send: ok }), 'not_configured');
  assert.equal(enviados.length, 0);
  assert.equal(await sendReportNotice('spam', { env, now, send: ok }), 'sent');
});

test('no máximo 1 por hora, mesmo com denúncias juntas; ao reiniciar, recomeça', async () => {
  const juntas = await Promise.all([1, 2, 3].map(() => sendReportNotice('spam', { env, now, send: ok })));
  assert.deepEqual(juntas, ['sent', 'recent', 'recent']);
  agora += NOTICE_EVERY_MS - 1;
  assert.equal(await sendReportNotice('spam', { env, now, send: ok }), 'recent');
  agora += 1;
  assert.equal(await sendReportNotice('spam', { env, now, send: ok }), 'sent');
  assert.equal(enviados.length, 2);
  resetReportNotice();
  assert.equal(await sendReportNotice('spam', { env, now, send: ok }), 'sent');
});

test('perigoso tem a sua própria vez: uma comum não a cala, nem o contrário; e-mail igual', async () => {
  const manda = (motivo, send = ok) => sendReportNotice(motivo, { env, now, send });
  assert.equal(await manda('ofensa'), 'sent');
  assert.equal(await manda('perigoso'), 'sent');
  assert.deepEqual(enviados[0], enviados[1]);
  for (const motivo of ['ofensa', 'improprio', 'spam', 'outro', 'perigoso']) assert.equal(await manda(motivo), 'recent', motivo);
  agora += NOTICE_EVERY_MS;
  assert.equal(await manda('perigoso'), 'sent');
  assert.equal(await manda('spam'), 'sent');
  // Recusa de um não solta a vez do outro.
  agora += NOTICE_EVERY_MS;
  assert.equal(await manda('perigoso'), 'sent');
  assert.equal(await manda('spam', comResposta(async () => ({ ok: false, status: 500 }))), 'http_500');
  assert.equal(await manda('perigoso'), 'recent');
});

test('falha: só o código vai para o log; recusado tenta de novo, sem resposta espera a hora', async () => {
  const linhas = [];
  const avisos = ['log', 'warn', 'error'].map((n) => mock.method(console, n, (...a) => { linhas.push(a.join(' ')); }));
  try {
    const recusa = comResposta(async () => ({ ok: false, status: 429 }));
    assert.equal(await sendReportNotice('spam', { env, now, send: recusa }), 'http_429');
    assert.equal(await sendReportNotice('spam', { env, now, send: recusa }), 'http_429');
    const mudo = comResposta((init) => new Promise((_, nao) => {
      init.signal.addEventListener('abort', () => nao(Object.assign(new Error(DESTINO), { name: 'AbortError' })));
    }));
    assert.equal(await sendReportNotice('spam', { env, now, send: mudo }), 'timeout');
    assert.equal(await sendReportNotice('spam', { env, now, send: ok }), 'recent');
    resetReportNotice();
    assert.equal(await sendReportNotice('spam', { env, now, send: comResposta(async () => { throw new TypeError(DESTINO); }) }), 'network');
    resetReportNotice();
    assert.equal(await sendReportNotice('spam', { env, now, send: async () => { throw new Error(DESTINO); } }), 'error');
  } finally {
    avisos.forEach((a) => a.mock.restore());
  }
  assert.deepEqual(linhas, ['E-mail não enviado: http_429', 'E-mail não enviado: http_429',
    'E-mail não enviado: timeout', 'E-mail não enviado: network', 'Aviso de denúncia não enviado: error']);
});
