// Bug B1 (30/11): a resposta reserva do Grande Irmão. Textos em pt-BR com
// acento; diz que não é resposta à pergunta; dia livre não manda fazer a
// tarefa; a reserva não gasta uma das 4 respostas; a crise continua antes e
// depois da IA. Banco simulado e OpenAI interceptada.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const assistantRouter = require('../routes/assistant');
const { buildLocalAssistantFallback, FALLBACK_INTRO, FALLBACK_FREE_DAY } = assistantRouter;

const app = express();
app.use(express.json());
app.use('/api/assistant', assistantRouter);

// Dia da semana de hoje em Lisboa (1 = segunda ... 7 = domingo).
const HOJE = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Lisbon', weekday: 'short' }).format(new Date())];
const FORA_DE_HOJE = [1, 2, 3, 4, 5, 6, 7].filter((d) => d !== HOJE).slice(0, 3);

const st = {};
function mission(userId) {
  return {
    id: 100 + userId, user_id: userId, partner_id: null, status: 'active', mode: 'solo',
    category: 'aprendizagem', level: 'base', proof_mode: 'study_note', title: 'Projeto nexus',
    daily_minimum: '10 minutos', why_it_matters: 'aprender', fallback_plan: 'ler 5 minutos',
    study_focus: null, study_current_stage: null, study_target_outcome: null, context: st.context,
    started_at: new Date(Date.now() - 2 * 86400000), mission_weekdays: st.weekdays, duration_days: 30
  };
}
function handle(sql, params = []) {
  const text = String(sql);
  if (/FROM missions/i.test(text)) {
    const m = mission(st.userId);
    if (Number(m.id) !== Number(params[0]) || Number(m.user_id) !== Number(params[1])) return { rows: [] };
    return { rows: [m] };
  }
  if (/reminder_time/.test(text) && /FROM users/.test(text)) {
    return { rows: [{ reminder_time: '08:00', timezone: 'Europe/Lisbon' }] };
  }
  return { rows: [] };
}

const sent = [];
let reply = null;
let server;
let baseUrl;
const originalKey = process.env.OPENAI_API_KEY;
let nextUser = 500;

async function ask(userId, question = 'o que eu posso pesquisar no Google para melhorar meus estudos?') {
  st.userId = userId;
  const r = await fetch(`${baseUrl}/api/assistant/mission`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${jwt.sign({ userId }, process.env.JWT_SECRET)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mission_id: 100 + userId, question })
  });
  return { status: r.status, body: await r.json() };
}

const SEM_ACENTO = /\b(nao|voce|amanha|comecando|padrao|minimo|versao|duracao|saida|presenca|tres|ultimo|missao)\b/i;
const VOZ_PT_PT = /\b(fecha|escreve|faz|registra|revisa|avanca|tenta|negocia|usa|deixa|responde)\b(?! a\b)/;

describe('B1: resposta reserva do Grande Irmão', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb((sql, params) => handle(sql, params)));
    mock.method(https, 'request', (options, onResponse) => {
      const req = new EventEmitter();
      let body = '';
      req.setTimeout = () => req;
      req.write = (chunk) => { body += chunk; };
      req.destroy = (err) => { if (err) req.emit('error', err); };
      req.end = () => {
        sent.push(body);
        const res = new EventEmitter();
        res.statusCode = reply.status;
        onResponse(res);
        res.emit('data', reply.raw);
        res.emit('end');
      };
      return req;
    });
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    mock.restoreAll();
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalKey;
    if (server) await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    sent.length = 0;
    st.weekdays = null;
    st.context = 'Estudo programação para fazer um app; estou no básico.';
    reply = { status: 200, raw: JSON.stringify({ output_text: 'Pesquise «técnica de Feynman».' }) };
    process.env.OPENAI_API_KEY = 'chave-falsa-de-teste';
  });

  // ---------- Textos ----------

  test('todos os textos da reserva: pt-BR com acento, «você», sem a voz de Portugal', () => {
    const perguntas = ['plano de 3 dias', 'como faço a nota?', 'estou perdido', 'prova?', 'sem vontade', 'por que isto importa?', 'oi'];
    const textos = [];
    for (const category of ['aprendizagem', 'fitness', 'criatividade', 'habito', 'outra']) {
      for (const q of perguntas) {
        for (const reason of ['missing_api_key', 'openai_unavailable', 'daily_limit']) {
          textos.push(buildLocalAssistantFallback({ category, title: 'Ler' }, [], q, { reason }));
          textos.push(buildLocalAssistantFallback({ category, title: 'Ler' }, [{ completed: true, note: 'x', day_number: 3 }], q, { reason }));
        }
      }
    }
    textos.push(buildLocalAssistantFallback({}, [], 'oi', { freeDay: true }));
    for (const t of textos) {
      assert.doesNotMatch(t, SEM_ACENTO, t);
      assert.doesNotMatch(t, VOZ_PT_PT, t);
      assert.doesNotMatch(t, /!|incrível|parabéns|você consegue/i, t);
    }
  });

  test('a reserva diz na primeira frase que não é resposta à pergunta', () => {
    const t = buildLocalAssistantFallback({ category: 'aprendizagem', title: 'Projeto nexus', daily_minimum: '10 minutos' }, [], 'o que pesquisar?', { reason: 'openai_unavailable' });
    assert.ok(t.startsWith('Agora não consigo responder perguntas. O que vale para hoje:'), t);
    assert.match(t, /Feche 10 minutos em Projeto nexus, começando pelo básico\./);
    const comEtapa = buildLocalAssistantFallback({ category: 'aprendizagem', title: 'X', study_current_stage: 'o capítulo 2' }, [], 'oi');
    assert.match(comEtapa, /começando por o capítulo 2|começando por/);
    assert.equal(FALLBACK_INTRO.missing_api_key, 'Agora não consigo responder perguntas. O que vale para hoje:');
    assert.ok(buildLocalAssistantFallback({}, [], 'x', { reason: 'daily_limit' }).startsWith('Você já usou as 4 respostas de hoje. Amanhã tem mais.'));
  });

  // ---------- Dia livre ----------

  test('negado: dia livre sem chave: a reserva NÃO manda fazer a tarefa', async () => {
    delete process.env.OPENAI_API_KEY;
    st.weekdays = FORA_DE_HOJE;
    const res = await ask(nextUser++);
    assert.equal(res.body.source, 'fallback');
    assert.equal(res.body.answer, FALLBACK_FREE_DAY.replace('{minimo}', '10 minutos'));
    assert.doesNotMatch(res.body.answer, /\bFeche\b|\bFaça\b/);
  });

  test('dia da missão sem chave: a reserva traz o que vale para hoje', async () => {
    delete process.env.OPENAI_API_KEY;
    st.weekdays = [1, 2, 3, 4, 5, 6, 7];
    const res = await ask(nextUser++);
    assert.ok(res.body.answer.startsWith('Agora não consigo responder perguntas.'));
    assert.match(res.body.answer, /Feche 10 minutos em Projeto nexus, começando pelo básico/);
  });

  test('dia livre com IA: o prompt diz que é dia livre e proíbe mandar fazer a tarefa', async () => {
    st.weekdays = FORA_DE_HOJE;
    const res = await ask(nextUser++);
    assert.equal(res.body.source, 'openai');
    assert.match(sent[0], /hoje: dia livre \(sem tarefa\)/);
    assert.match(sent[0], /Hoje é dia livre na missão: termine dizendo que hoje não há tarefa/);
    assert.match(sent[0], /Não mande cumprir nada hoje\./);
    assert.match(sent[0], /Responda à dúvida de verdade/);
  });

  // ---------- A reserva não conta ----------

  test('negado: erro da IA não gasta uma das 4; só a resposta real conta', async () => {
    const u = nextUser++;
    reply = { status: 500, raw: '{}' };
    for (let i = 0; i < 6; i += 1) {
      const res = await ask(u);
      assert.equal(res.body.fallback_reason, 'openai_unavailable');
      assert.equal(res.body.uses_left, 4, `tentativa ${i + 1}`);
      assert.ok(res.body.answer.startsWith('Agora não consigo responder perguntas.'));
    }
    reply = { status: 200, raw: JSON.stringify({ output_text: 'resposta real' }) };
    const lefts = [];
    for (let i = 0; i < 4; i += 1) lefts.push((await ask(u)).body.uses_left);
    assert.deepEqual(lefts, [3, 2, 1, 0]);
    const quinta = await ask(u);
    assert.equal(quinta.body.fallback_reason, 'daily_limit');
    assert.equal(quinta.body.uses_left, 0);
    assert.ok(quinta.body.answer.startsWith('Você já usou as 4 respostas de hoje.'));
  });

  test('negado: sem chave não gasta (uses_left fica 4)', async () => {
    delete process.env.OPENAI_API_KEY;
    const u = nextUser++;
    for (let i = 0; i < 5; i += 1) assert.equal((await ask(u)).body.uses_left, 4);
  });

  // ---------- Crise continua ----------

  test('crise na pergunta: nada vai à IA e a resposta é a de crise (com e sem chave)', async () => {
    const res = await ask(nextUser++, 'quero me matar');
    assert.equal(res.body.crisis, true);
    assert.equal(sent.length, 0);
    delete process.env.OPENAI_API_KEY;
    const semChave = await ask(nextUser++, 'quero me matar');
    assert.equal(semChave.body.crisis, true);
  });

  test('crise na resposta da IA: não aparece e não gasta', async () => {
    const u = nextUser++;
    reply = { status: 200, raw: JSON.stringify({ output_text: 'quero morrer' }) };
    const res = await ask(u);
    assert.equal(res.body.crisis, true);
    assert.equal(res.body.answer.includes('morrer'), false);
    reply = { status: 200, raw: JSON.stringify({ output_text: 'ok' }) };
    assert.equal((await ask(u)).body.uses_left, 3);
  });
});
