// A conta do dia do Resend (100): o aviso de decisão tem cota própria e pequena,
// não tira das outras duas, e o aviso à equipe entra na conta. Nada é enviado.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const limits = require('../lib/email-limits');
const { sendReportNotice, resetReportNotice, NOTICE_EVERY_MS } = require('../lib/report-notice');

const DAY = Date.parse('2026-12-29T01:00:00Z');
const times = (fn, n = 200) => Array.from({ length: n }, (_, i) => fn(i)).filter((r) => r.ok).length;
const confirmar = (i) => limits.consumeSend(i + 1, `10.0.${i % 250}.1`, `c${i}@exemplo.test`, DAY);
const esqueci = (i) => limits.consumeForgotSend(`e${i}@exemplo.test`, DAY);
const decisao = () => limits.consumeDecisionSend(DAY);
const equipe = () => limits.consumeTeamNotice(DAY);

beforeEach(() => {
  limits.resetForTests();
  resetReportNotice();
});

test('o aviso de decisão vai até 10 e as outras duas cotas continuam inteiras', () => {
  assert.deepEqual([times(decisao), times(confirmar), times(esqueci)], [10, 50, 30]);
  assert.equal(limits.consumeDecisionSend(DAY + 24 * 60 * 60 * 1000).ok, true, 'no dia seguinte volta');
});

test('com as outras duas cheias, ele ainda tem a sua', () => {
  assert.deepEqual([times(confirmar), times(esqueci), times(decisao)], [50, 30, 10]);
});

test('o aviso à equipe entra na conta: primeiro sai da folga do aviso de decisão', () => {
  assert.equal(times(equipe, 14), 14);
  assert.deepEqual([times(decisao), times(confirmar), times(esqueci)], [6, 50, 30]);
  limits.resetForTests();
  times(equipe, 20);
  assert.equal(times(decisao), 0);
});

test('nunca passa de 100 no dia, em qualquer ordem', () => {
  const kinds = [confirmar, esqueci, decisao, equipe];
  for (let at = 0; at < kinds.length; at += 1) {
    limits.resetForTests();
    const order = [...kinds.slice(at), ...kinds.slice(0, at)];
    assert.ok(order.reduce((sum, kind) => sum + times(kind), 0) <= 100, String(at));
  }
});

test('o que o Resend recusou volta para a cota, e nunca fica negativo', () => {
  limits.giveBackDecisionSend(DAY);
  assert.equal(times(decisao), 10);
  limits.giveBackDecisionSend(DAY);
  assert.equal(times(decisao), 1);
  limits.giveBackDecisionSend(DAY + 24 * 60 * 60 * 1000);
  assert.equal(times(decisao), 0);
});

test('o aviso à equipe conta quando sai, devolve quando é recusado e para nos 100', async () => {
  const env = { MODERATION_ALERT_EMAIL: 'equipe@exemplo.test', RESEND_API_KEY: 'chave-falsa' };
  let sent = 0;
  const notice = (hour, result) => sendReportNotice('spam', {
    env, now: () => DAY + hour * NOTICE_EVERY_MS, send: async () => { sent += 1; return result; }
  });
  for (let h = 0; h < 4; h += 1) assert.equal(await notice(h, { ok: false, reason: 'http_500' }), 'http_500');
  for (let h = 4; h < 15; h += 1) assert.equal(await notice(h, { ok: true }), 'sent');
  assert.equal(times(decisao), 9, '11 da equipe saíram da folga de 20; as recusadas não contam');
  times(equipe);
  sent = 0;
  assert.equal(await notice(16, { ok: true }), 'limit');
  assert.equal(sent, 0);
});
