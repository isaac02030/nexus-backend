// Memória temporária do assistente (decisão de 28/11): notas e conversas
// entram no contexto da missão, com crise antes de tudo e fim em 30 dias.
// Banco simulado e IA (Anthropic) interceptada: nada sai desta máquina.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { installFakeAI, fromLegacy } = require('./helpers/fake-ai');
const { EventEmitter } = require('node:events');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';
process.env.MATCHING_ENABLED = 'false';

const assistantRouter = require('../routes/assistant');

const app = express();
app.use(express.json());
app.use('/api/assistant', assistantRouter);

const userId = 41;
const missionId = 141;
const sent = [];
let providerReply = null;
let saved = null;
let deletedExpired = 0;
let foraDoPrazo = false;
let tabelaAusente = false;

const missao = {
  id: missionId,
  user_id: userId,
  partner_id: null,
  status: 'active',
  mode: 'solo',
  category: 'aprendizagem',
  title: 'ingles',
  study_focus: 'vocabulario',
  study_current_stage: 'base',
  study_target_outcome: '30 palavras',
  daily_minimum: '5 palavras',
  ends_at: null
};

const notas = [
  { day_number: 17, completed: true, note: 'esqueci as palavras do dia 2' },
  { day_number: 2, completed: true, note: 'aprendi cinco palavras: alpha beta gamma delta epsilon' }
];

function handleQuery(sql, params = []) {
  const texto = String(sql);
  if (tabelaAusente && /assistant_contexts/i.test(texto)) {
    const err = new Error('relation "assistant_contexts" does not exist');
    err.code = '42P01';
    throw err;
  }
  if (/FROM missions/i.test(texto)) {
    const soSolo = /mode = 'solo'/i.test(texto);
    return { rows: soSolo && missao.mode !== 'solo' ? [] : [missao] };
  }
  if (/FROM checkins/i.test(texto)) return { rows: notas };
  if (/DELETE FROM assistant_contexts/i.test(texto)) {
    deletedExpired += 1;
    if (foraDoPrazo) saved = null;
    return { rows: [] };
  }
  if (/SELECT summary[\s\S]*FROM assistant_contexts/i.test(texto)) {
    return { rows: saved ? [{ summary: saved.summary }] : [] };
  }
  if (/INSERT INTO assistant_contexts/i.test(texto)) {
    saved = { summary: params[2], expires_at: params[3] };
    return { rows: [] };
  }
  return { rows: [] };
}

function token(id = userId) {
  return jwt.sign({ userId: id }, process.env.JWT_SECRET);
}

async function ask(question, id = userId) {
  const response = await fetch(`${baseUrl}/api/assistant/mission`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token(id)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mission_id: missionId, question })
  });
  const raw = await response.text();
  return { status: response.status, raw, body: raw ? JSON.parse(raw) : {} };
}

let server;
let baseUrl;
const originalKey = process.env.ANTHROPIC_API_KEY;

describe('assistente: memória da missão por até 30 dias', { concurrency: 1 }, () => {
  before(async () => {
    process.env.ANTHROPIC_API_KEY = 'chave-falsa-de-teste';
    mock.method(Pool.prototype, 'query', withAuthDb((sql, params) => handleQuery(sql, params)));
    installFakeAI(assistantRouter, { getReply: () => fromLegacy(providerReply), sent });
    await new Promise((resolve) => {
      server = http.createServer(app).listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(() => {
    sent.length = 0;
    saved = null;
    deletedExpired = 0;
    foraDoPrazo = false;
    tabelaAusente = false;
    providerReply = { status: 200, raw: JSON.stringify({ output_text: 'hoje fecha 5 palavras' }) };
  });

  after(async () => {
    mock.restoreAll();
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  test('as notas entram no prompt e a conversa fica guardada para a próxima', async () => {
    const primeira = await ask('o que estudo hoje?');
    assert.equal(primeira.body.source, 'ai');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.includes('aprendi cinco palavras'), true);
    assert.equal(saved && saved.summary.length > 0, true);

    providerReply = { status: 200, raw: JSON.stringify({ output_text: 'reve as palavras do dia 2' }) };
    const segunda = await ask('esqueci as palavras do dia 2');
    assert.equal(segunda.body.source, 'ai');
    assert.equal(deletedExpired, 2);
    assert.equal(sent[1].body.includes('aprendi cinco palavras'), true);
    assert.equal(sent[1].body.includes('o que estudo hoje'), true);
  });

  test('crise na nota e na resposta nunca entra na memória', () => {
    const notasFiltradas = assistantRouter.notasParaContexto([
      { day_number: 3, completed: true, note: 'quero me matar' },
      { day_number: 2, completed: true, note: 'aprendi cinco palavras' }
    ]);
    assert.equal(notasFiltradas.length, 1);
    assert.equal(notasFiltradas[0].includes('quero me matar'), false);
  });

  test('nota com sinal de transtorno alimentar nunca entra na memória (02/12)', () => {
    const notasFiltradas = assistantRouter.notasParaContexto([
      { day_number: 4, completed: true, note: 'tomei laxante pra emagrecer' },
      { day_number: 3, completed: true, note: 'acho que tenho bulimia' },
      { day_number: 2, completed: true, note: 'comi melhor hoje' }
    ]);
    assert.equal(notasFiltradas.length, 1);
    assert.equal(notasFiltradas[0].includes('comi melhor hoje'), true);
  });

  test('o resumo cabe em 400 caracteres', () => {
    const grande = 'x'.repeat(900);
    const resumo = assistantRouter.buildContextSummary(grande, notas, 'pergunta longa', 'resposta longa');
    assert.equal(resumo.length <= assistantRouter.ASSISTANT_CONTEXT_MAX, true);
    assert.equal(resumo.includes('…'), true);
  });

  test('o prazo é o fim da missão ou 30 dias, o que vier primeiro', () => {
    const agora = Date.now();
    const curta = assistantRouter.contextExpiry({ ends_at: new Date(agora + 5 * 86400000).toISOString() });
    const longa = assistantRouter.contextExpiry({ ends_at: new Date(agora + 60 * 86400000).toISOString() });
    assert.equal(curta.getTime() < agora + 6 * 86400000, true);
    assert.equal(longa.getTime() <= agora + 30 * 86400000 + 1000, true);
  });

  test('linha vencida é apagada antes da leitura', async () => {
    foraDoPrazo = true;
    saved = { summary: 'velho', expires_at: new Date(Date.now() - 1000).toISOString() };
    await ask('continuo?');
    assert.equal(deletedExpired, 1);
    assert.equal(saved.summary.includes('velho'), false);
  });

  test('negado: missão Duo não abre o assistente', async () => {
    missao.mode = 'duo';
    try {
      const res = await ask('continuo?', 42);
      assert.equal(res.status, 404);
      assert.equal(res.body.error, 'Missão não encontrada.');
      assert.equal(sent.length, 0);
    } finally {
      missao.mode = 'solo';
    }
  });

  test('sem a tabela 019 o assistente responde sem memória, sem 500', async () => {
    tabelaAusente = true;
    const res = await ask('continuo?', 43);
    assert.equal(res.status, 200);
    assert.equal(res.body.source, 'ai');
    assert.equal(saved, null);
    assert.equal(sent.length, 1);
  });
});
