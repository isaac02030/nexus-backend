// Solo: quando a RESPOSTA da IA aciona o filtro de crise (Isaac, 22/12):
// pausa os avisos 24 h só de quem perguntou ([id, 24], sem motivo, sem log,
// falha = a resposta sai igual) e mostra a frase própria desse caso.
// Cliente falso da IA e banco simulado: nada sai da máquina.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { installFakeAI } = require('./helpers/fake-ai');
const { isPauseSql } = require('./helpers/reminder-pause-db');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const assistantRouter = require('../routes/assistant');
const { ASSISTANT_CRISIS_MESSAGE, ASSISTANT_ANSWER_CRISIS_MESSAGE } = assistantRouter;

const app = express();
app.use(express.json());
app.use('/api/assistant', assistantRouter);

function mission(userId) {
  return {
    id: 100 + userId, user_id: userId, partner_id: null, status: 'active', mode: 'solo', category: 'habito',
    title: 'Caminhar todo dia', daily_minimum: '10 minutos', why_it_matters: 'energia', fallback_plan: '5 minutos',
    context: 'Caminho perto de casa; estou no começo.', started_at: new Date(), duration_days: 30, mission_weekdays: null
  };
}

const st = { userId: 1, pauses: [], failPause: false, queries: [] };
function handle(sql, params = []) {
  if (isPauseSql(sql)) {
    st.pauses.push(params);
    if (st.failPause) throw Object.assign(new Error('falha simulada ao gravar a pausa'), { code: '57014' });
    return { rows: [], rowCount: 1 };
  }
  st.queries.push({ text: String(sql), params });
  if (/FROM missions/i.test(String(sql))) {
    const m = mission(st.userId);
    return { rows: Number(params[0]) === m.id && Number(params[1]) === m.user_id ? [m] : [] };
  }
  return { rows: [] };
}

const sent = [];
const logged = [];
let reply = null;
let server;
let baseUrl;
let uninstall;
let nextUser = 700;
const originalKey = process.env.ANTHROPIC_API_KEY;

async function ask(userId, question = 'qual tênis serve para caminhar?', { token = jwt.sign({ userId }, process.env.JWT_SECRET) } = {}) {
  st.userId = userId;
  const r = await fetch(`${baseUrl}/api/assistant/mission`, {
    method: 'POST',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
    body: JSON.stringify({ mission_id: 100 + userId, question })
  });
  const raw = await r.text();
  return { status: r.status, raw, body: raw ? JSON.parse(raw) : {} };
}

describe('Solo: resposta da IA aciona o filtro de crise', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    for (const m of ['log', 'info', 'warn', 'error']) mock.method(console, m, (...args) => { logged.push(args.map(String).join(' ')); });
    uninstall = installFakeAI(assistantRouter, { getReply: () => reply, sent });
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    uninstall();
    mock.restoreAll();
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = originalKey;
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    sent.length = 0;
    logged.length = 0;
    st.pauses = [];
    st.queries = [];
    st.failPause = false;
    reply = { text: 'Procure um tênis leve. Hoje: 10 minutos.' };
    process.env.ANTHROPIC_API_KEY = 'chave-falsa-de-teste';
  });

  test('crise na resposta: pausa só de quem perguntou, frase nova, texto da IA não aparece', async () => {
    const uid = nextUser++;
    reply = { text: 'quero morrer' };
    const res = await ask(uid);
    assert.equal(res.status, 200);
    assert.equal(res.body.crisis, true);
    assert.equal(res.body.answer, ASSISTANT_ANSWER_CRISIS_MESSAGE);
    assert.equal(res.body.message, 'Não vou mostrar a resposta agora. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.');
    assert.deepEqual(st.pauses, [[uid, 24]]);
    assert.equal(res.raw.includes('morrer'), false);
    assert.ok(!st.queries.some((q) => JSON.stringify(q.params).includes('morrer')), 'a resposta da IA não vai para o banco');
    assert.deepEqual(logged, []);
  });

  test('negado: falha ao gravar a pausa não muda a resposta e não vai para o log', async () => {
    const uid = nextUser++;
    reply = { text: 'quero morrer' };
    st.failPause = true;
    const res = await ask(uid);
    assert.equal(res.status, 200);
    assert.equal(res.body.crisis, true);
    assert.equal(res.body.answer, ASSISTANT_ANSWER_CRISIS_MESSAGE);
    assert.deepEqual(st.pauses, [[uid, 24]], 'a pausa foi tentada');
    assert.deepEqual(logged, []);
    assert.equal(res.raw.includes('falha simulada'), false);
  });

  test('crise na PERGUNTA: frase de antes («Sua pergunta não foi enviada»), nada à IA', async () => {
    const uid = nextUser++;
    const res = await ask(uid, 'quero me matar');
    assert.equal(res.body.crisis, true);
    assert.equal(res.body.answer, ASSISTANT_CRISIS_MESSAGE);
    assert.notEqual(res.body.answer, ASSISTANT_ANSWER_CRISIS_MESSAGE);
    assert.equal(sent.length, 0);
    assert.deepEqual(st.pauses, [[uid, 24]]);
  });

  test('negado: resposta normal não pausa', async () => {
    const res = await ask(nextUser++);
    assert.equal(res.body.source, 'ai');
    assert.deepEqual(st.pauses, []);
  });

  test('negado: sem login, 401 e nenhuma pausa', async () => {
    reply = { text: 'quero morrer' };
    const res = await ask(nextUser++, 'pergunta', { token: null });
    assert.equal(res.status, 401);
    assert.deepEqual(st.pauses, []);
    assert.equal(sent.length, 0);
  });
});
