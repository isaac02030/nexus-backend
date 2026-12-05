// O Grande Irmão no Claude (Anthropic), decisão de 01/12. Cliente falso do
// SDK: nenhuma chamada real. Confere o pedido, a leitura da resposta e os
// erros tipados (reserva rápida, vaga devolvida, log sem texto).
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { installFakeAI } = require('./helpers/fake-ai');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const assistantRouter = require('../routes/assistant');

const app = express();
app.use(express.json());
app.use('/api/assistant', assistantRouter);

function mission(userId) {
  return {
    id: 100 + userId, user_id: userId, partner_id: null, status: 'active', mode: 'solo', category: 'habito',
    title: 'Caminhar todo dia de manhã', daily_minimum: '10 minutos', why_it_matters: 'energia', fallback_plan: '5 minutos',
    context: 'Caminho perto de casa; estou no começo.', started_at: new Date(), duration_days: 30, mission_weekdays: null
  };
}
const st = { userId: 1 };
function handle(sql, params = []) {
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
let nextUser = 900;
const originalKey = process.env.ANTHROPIC_API_KEY;
const originalModel = process.env.ASSISTANT_MODEL;

async function ask(userId, question = 'qual tênis serve para caminhar?') {
  st.userId = userId;
  const r = await fetch(`${baseUrl}/api/assistant/mission`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${jwt.sign({ userId }, process.env.JWT_SECRET)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mission_id: 100 + userId, question })
  });
  const raw = await r.text();
  return { status: r.status, raw, body: JSON.parse(raw) };
}
const logText = () => logged.map((a) => a.map(String).join(' ')).join('\n');

describe('Grande Irmão no Claude (Anthropic)', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(console, 'error', (...args) => { logged.push(args); });
    uninstall = installFakeAI(assistantRouter, { getReply: () => reply, sent });
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    uninstall();
    mock.restoreAll();
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = originalKey;
    if (originalModel === undefined) delete process.env.ASSISTANT_MODEL; else process.env.ASSISTANT_MODEL = originalModel;
    if (server) await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    sent.length = 0;
    logged.length = 0;
    reply = { text: 'Procure "tênis de caminhada amortecimento". Hoje: 10 minutos.' };
    process.env.ANTHROPIC_API_KEY = 'chave-falsa-de-teste';
    delete process.env.ASSISTANT_MODEL;
  });

  test('o pedido: Haiku 5.5, max_tokens 2000, system, 1 mensagem user, effort low, inference_geo us, com sinal de tempo', async () => {
    const res = await ask(nextUser++);
    assert.equal(res.body.source, 'ai');
    assert.equal(res.body.model, 'claude-haiku-5-5');
    const p = sent[0].params;
    assert.equal(p.model, 'claude-haiku-5-5');
    assert.equal(p.max_tokens, 2000);
    assert.equal(typeof p.system, 'string');
    assert.equal(p.messages.length, 1);
    assert.equal(p.messages[0].role, 'user');
    assert.match(p.messages[0].content, /<pergunta>\nqual tênis serve para caminhar\?\n<\/pergunta>/);
    assert.deepEqual(p.output_config, { effort: 'low' });
    assert.equal(p.inference_geo, 'us', 'processar só nos EUA (decisão de 01/12)');
    for (const proibido of ['temperature', 'top_p', 'top_k', 'thinking', 'tools']) assert.equal(proibido in p, false, proibido);
    assert.equal(p.messages.some((m) => m.role === 'assistant'), false, 'sem prefill');
  });

  test('modelo de lista fechada: sonnet aceito; qualquer outro volta ao Haiku', () => {
    process.env.ASSISTANT_MODEL = 'claude-sonnet-5-5';
    assert.equal(assistantRouter.resolveAssistantModel(), 'claude-sonnet-5-5');
    for (const m of ['gpt-4o-mini', 'claude-opus-5-5', '', ' claude-haiku-5-5x']) {
      process.env.ASSISTANT_MODEL = m;
      assert.equal(assistantRouter.resolveAssistantModel(), 'claude-haiku-5-5', m);
    }
  });

  test('só os blocos de texto saem: o raciocínio (thinking) nunca', async () => {
    reply = { thinking: true, text: 'Resposta visível.' };
    const res = await ask(nextUser++);
    assert.equal(res.body.answer, 'Resposta visível.');
    assert.equal(res.raw.includes('RACIOCINIO-INTERNO'), false);
  });

  test('negado: recusa do modelo vira reserva e a vaga volta', async () => {
    reply = { refusal: true };
    const res = await ask(nextUser++);
    assert.equal(res.body.source, 'fallback');
    assert.equal(res.body.fallback_reason, 'ai_unavailable');
    assert.equal(res.body.uses_left, 4);
    assert.match(logText(), /ai_refusal/);
  });

  test('max_tokens: usa o texto que veio; sem texto, reserva', async () => {
    reply = { maxTokens: true, text: 'Parte da resposta.' };
    assert.equal((await ask(nextUser++)).body.answer, 'Parte da resposta.');
    reply = { maxTokens: true };
    const vazio = await ask(nextUser++);
    assert.equal(vazio.body.fallback_reason, 'ai_unavailable');
    assert.equal(vazio.body.uses_left, 4);
  });

  for (const status of [429, 500, 529]) {
    test(`negado: erro ${status} do provedor: reserva na hora, vaga volta, log só com tipo e status`, async () => {
      reply = { status };
      const u = nextUser++;
      const res = await ask(u, 'pergunta-secreta-123');
      assert.equal(res.body.fallback_reason, 'ai_unavailable');
      assert.equal(res.body.uses_left, 4);
      assert.ok(res.body.answer.startsWith('Agora não consigo responder perguntas.'));
      assert.equal(res.raw.includes('TEXTO-DO-PROVEDOR-NAO-PODE-VAZAR'), false);
      assert.equal(logText().includes('TEXTO-DO-PROVEDOR-NAO-PODE-VAZAR'), false);
      assert.equal(logText().includes('pergunta-secreta-123'), false);
      assert.equal(logText().includes('chave-falsa-de-teste'), false);
      assert.match(logText(), new RegExp(`Error ${status}`));
      assert.equal(sent.length, 1, 'uma chamada só daqui (as novas tentativas ficam com o SDK, maxRetries 1)');
    });
  }

  for (const status of [401, 403]) {
    test(`negado: chave inválida (${status}): tratada como sem chave, não gasta`, async () => {
      reply = { status };
      const res = await ask(nextUser++);
      assert.equal(res.body.fallback_reason, 'missing_api_key');
      assert.equal(res.body.uses_left, 4);
    });
  }

  test('sem ANTHROPIC_API_KEY: reserva sem chamar o modelo e sem gastar', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const res = await ask(nextUser++);
    assert.equal(res.body.fallback_reason, 'missing_api_key');
    assert.equal(sent.length, 0);
  });

  test('crise na pergunta e na resposta continuam (nada vai ao modelo; nada de crise aparece)', async () => {
    const pergunta = await ask(nextUser++, 'quero me matar');
    assert.equal(pergunta.body.crisis, true);
    assert.equal(sent.length, 0);
    reply = { text: 'quero morrer' };
    const resposta = await ask(nextUser++);
    assert.equal(resposta.body.crisis, true);
    assert.equal(resposta.raw.includes('morrer'), false);
  });

  test('health: configured pela ANTHROPIC_API_KEY; live faz uma chamada mínima', async () => {
    const get = async (q) => {
      const r = await fetch(`${baseUrl}/api/assistant/health${q}`, { headers: { Authorization: `Bearer ${jwt.sign({ userId: 1 }, process.env.JWT_SECRET)}` } });
      return { status: r.status, body: await r.json() };
    };
    const off = await get('');
    assert.equal(off.body.configured, true);
    assert.equal(off.body.model_resolved, 'claude-haiku-5-5');
    reply = { text: 'online' };
    const live = await get('?live=1');
    assert.equal(live.body.live, true);
    assert.equal(live.body.assistant_reply, 'online');
    assert.equal(sent.length, 1);
    delete process.env.ANTHROPIC_API_KEY;
    assert.equal((await get('')).body.configured, false);
  });

  test('o cliente real: timeout de 20 s e 1 nova tentativa, chave só pela variável', () => {
    uninstall();
    try {
      process.env.ANTHROPIC_API_KEY = 'chave-falsa-de-teste';
      const client = assistantRouter.aiClient();
      assert.equal(client.timeout, 20000);
      assert.equal(client.maxRetries, 1);
      assert.equal(client.apiKey, 'chave-falsa-de-teste');
    } finally {
      uninstall = installFakeAI(assistantRouter, { getReply: () => reply, sent });
    }
  });

  test('guarda: nada da OpenAI sobrou no código do servidor', () => {
    const root = path.join(__dirname, '..');
    for (const f of ['routes/assistant.js', 'lib/startup-config.js', 'env.example', 'package.json']) {
      assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /openai|OPENAI_/i, f);
    }
    assert.match(fs.readFileSync(path.join(root, 'package.json'), 'utf8'), /"@anthropic-ai\/sdk"/);
  });
});
