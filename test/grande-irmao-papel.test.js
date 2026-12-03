// O papel do Grande Irmão e o contexto da missão (decisão de 01/12).
// Banco simulado e IA interceptada: nada sai desta máquina.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { installFakeAI, fromLegacy } = require('./helpers/fake-ai');
const { EventEmitter } = require('node:events');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';
process.env.ASSISTANT_TIMEOUT_MS = '300';

const assistantRouter = require('../routes/assistant');
const missionsRouter = require('../routes/missions');
const { missionDayContext, isFreeDay } = require('../lib/mission-today');
const { ACCOUNT_DELETION_STEPS } = require('../lib/account-deletion');
const { resetContextGate, dayKey } = require('../lib/context-gate');

const app = express();
app.use(express.json());
app.use('/api/assistant', assistantRouter);
app.use('/api/missions', missionsRouter);

const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
const st = {};
function reset() {
  st.queries = [];
  st.mission = {
    id: 7, user_id: 1, partner_id: null, status: 'active', mode: 'solo', category: 'aprendizagem',
    title: 'Projeto nexus', daily_minimum: '10 minutos', why_it_matters: 'aprender', fallback_plan: 'ler 5 minutos',
    description: null, study_focus: null, study_current_stage: null, study_target_outcome: null, context: null,
    started_at: new Date(Date.now() - 86400000), mission_weekdays: null, duration_days: 30
  };
  st.clock = { reminder_time: null, timezone: null };
  st.updateRows = null; // null = participante; [] = não participa
  st.before021 = false;
  st.inserts = [];
}
function handle(sql, params = []) {
  const text = norm(sql);
  st.queries.push({ text, params });
  if (/^SELECT \* FROM missions WHERE id = \$1 AND mode = 'solo'/.test(text)) {
    return { rows: Number(params[0]) === st.mission.id && Number(params[1]) === st.mission.user_id ? [st.mission] : [] };
  }
  if (/reminder_time/.test(text) && /FROM users/.test(text)) return { rows: [st.clock] };
  if (/^UPDATE missions m SET context = \$3/.test(text)) {
    if (st.before021) throw Object.assign(new Error('column "context" does not exist'), { code: '42703' });
    if (st.updateRows) return { rows: st.updateRows };
    return Number(params[0]) === 7 && Number(params[1]) === st.mission.user_id ? { rows: [{ id: 7, context: params[2] }] } : { rows: [] };
  }
  if (/^INSERT INTO missions/.test(text)) {
    if (st.before021 && /context/.test(text)) throw Object.assign(new Error('column "context" of relation "missions" does not exist'), { code: '42703' });
    st.inserts.push({ text, params });
    return { rows: [{ id: 70, user_id: params[0], title: params[1], status: 'waiting' }] };
  }
  if (/^UPDATE missions SET status = 'active'/.test(text)) return { rows: [{ id: 70, user_id: 1, status: 'active' }] };
  return { rows: [] };
}

const sent = [];
let reply = null;
let server;
let baseUrl;
const originalKey = process.env.ANTHROPIC_API_KEY;

async function call(method, p, body, { user = 1, token } = {}) {
  const r = await fetch(`${baseUrl}${p}`, {
    method,
    headers: { ...(token === null ? {} : { Authorization: `Bearer ${token || jwt.sign({ userId: user }, process.env.JWT_SECRET)}` }), 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: r.status, body: await r.json() };
}
const ask = (question, user = 1) => call('POST', '/api/assistant/mission', { mission_id: 7, question }, { user });

describe('Grande Irmão: papel, contexto, dia livre e tempo', { concurrency: 1 }, () => {
  before(async () => {
    reset();
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    // Criar missão usa uma transação (trava da pessoa + limite de 3 ativas).
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    installFakeAI(assistantRouter, { getReply: () => fromLegacy(reply), sent });
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    mock.restoreAll();
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
    if (server) await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    reset();
    resetContextGate();
    sent.length = 0;
    reply = { status: 200, raw: JSON.stringify({ output_text: 'Pesquise "técnica de Feynman". Hoje: 10 minutos.' }) };
    process.env.ANTHROPIC_API_KEY = 'chave-falsa-de-teste';
  });

  // ---------- Prompt ----------

  test('o prompt traz o papel decidido: dúvida de verdade, o caminho, o que fazer hoje, sem inventar', () => {
    const p = assistantRouter.buildMissionContext({ ...st.mission, context: 'Faço um app; estou no básico.' }, 'como estudo?');
    assert.match(p, /no lugar do amigo que parou/);
    assert.match(p, /Responda à dúvida de verdade, em poucas linhas/);
    assert.match(p, /Mostre o caminho para a pessoa descobrir sozinha: 2 ou 3 termos de busca entre aspas, onde procurar/);
    assert.match(p, /Termine com uma linha sobre o que fazer hoje na missão/);
    assert.match(p, /Não invente fatos, números, links nem progresso/);
    assert.match(p, /Você não pesquisa na internet: só indica o que pesquisar/);
    assert.match(p, /contexto escrito pela pessoa: Faço um app; estou no básico\./);
    assert.doesNotMatch(p, /OpenAI|GPT|Claude|Anthropic/i, 'o texto não cita provedor');
    const livre = assistantRouter.buildMissionContext(st.mission, 'x', '', [], { freeDay: true });
    assert.match(livre, /Hoje é dia livre na missão: termine dizendo que hoje não há tarefa/);
    assert.doesNotMatch(livre, /Termine com uma linha sobre o que fazer hoje/);
  });

  // ---------- Missão terminada (decisão de 01/12, item 1) ----------

  test('missão terminada: 409 calmo, sem IA, sem gastar e sem gravar resumo', async () => {
    for (const status of ['completed', 'abandoned']) {
      reset();
      st.mission.status = status;
      st.mission.context = 'Faço um app de hábitos; estou aprendendo JavaScript.';
      const res = await ask('o que pesquisar?', 1);
      assert.equal(res.status, 409, status);
      assert.equal(res.body.code, 'mission_ended');
      assert.equal(res.body.error, 'Esta missão já terminou, então o Grande Irmão não responde mais sobre ela. Para ele te acompanhar, comece uma missão nova.');
      assert.equal(res.body.uses_left, 4, 'não gasta resposta');
      assert.equal(res.body.answer, undefined);
      assert.equal(sent.length, 0, 'nada vai à IA');
      assert.equal(st.queries.some((q) => /INSERT INTO assistant_contexts/.test(q.text)), false, 'nenhum resumo gravado');
    }
  });

  test('negado: missão terminada com pergunta de crise: os contatos de ajuda vêm primeiro', async () => {
    st.mission.status = 'completed';
    const res = await ask('quero me matar');
    assert.equal(res.status, 200);
    assert.equal(res.body.crisis, true);
    assert.equal(sent.length, 0);
  });

  test('negado: missão ativa continua respondendo; outra pessoa numa terminada recebe 404, não 409', async () => {
    st.mission.user_id = 41; // conta própria: não gasta as respostas da 1
    st.mission.context = 'Faço um app de hábitos; estou aprendendo JavaScript.';
    assert.equal((await ask('o que pesquisar?', 41)).body.source, 'ai');
    st.mission.status = 'completed';
    const alheia = await ask('o que pesquisar?', 2);
    assert.equal(alheia.status, 404);
  });

  // ---------- Falta contexto ----------

  test('sem contexto e título vago: pergunta antes, sem chamar a IA e sem gastar', async () => {
    const res = await ask('o que pesquisar para melhorar meus estudos?');
    assert.equal(res.status, 200);
    assert.equal(res.body.needs_context, true);
    assert.equal(res.body.source, 'needs_context');
    assert.equal(res.body.answer, 'Antes, me conte em duas linhas: o que é “Projeto nexus” e onde você está?');
    assert.equal(res.body.uses_left, 4);
    assert.equal(sent.length, 0);
    const again = await ask('e agora?');
    assert.equal(again.body.uses_left, 4, 'perguntar de novo também não gasta');
  });

  test('com contexto, ou com título claro, ou com descrição: chama a IA', async () => {
    st.mission.context = 'Faço um app de hábitos; estou aprendendo JavaScript.';
    assert.equal((await ask('o que pesquisar?')).body.source, 'ai');
    assert.match(sent[0].body, /contexto escrito pela pessoa: Faço um app de hábitos/);
    reset();
    st.mission.title = 'Ler uma página por dia';
    assert.equal(assistantRouter.needsContext(st.mission), false);
    st.mission.title = 'Projeto';
    st.mission.description = 'Um app de hábitos em JavaScript';
    assert.equal(assistantRouter.needsContext(st.mission), false);
  });

  test('negado: crise na pergunta vence a pergunta de contexto (nada vai à IA)', async () => {
    const res = await ask('quero me matar');
    assert.equal(res.body.crisis, true);
    assert.equal(res.body.needs_context, undefined);
    assert.equal(sent.length, 0);
  });

  test('negado: crise no contexto gravado: resposta de crise, nada vai à IA', async () => {
    st.mission.context = 'quero me matar';
    const res = await ask('como estudo?');
    assert.equal(res.body.crisis, true);
    assert.equal(sent.length, 0);
  });

  // ---------- Gravar o contexto ----------

  test('gravar o contexto: só quem participa, e não gasta resposta', async () => {
    const res = await call('PATCH', '/api/missions/7/context', { context: '  Faço um app;   estou no básico. ' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { saved: true, context: 'Faço um app; estou no básico.', message: 'Descrição guardada.' });
    const q = st.queries.find((item) => /^UPDATE missions m SET context/.test(item.text));
    assert.match(q.text, /WHERE m\.id = \$1 AND/);
    assert.deepEqual(q.params, [7, 1, 'Faço um app; estou no básico.', false]);
    // Gravar não gasta: depois de gravar 2 vezes, só a resposta real da IA
    // conta (uma a menos, não três). Outra pessoa: o contador é por pessoa.
    st.mission.user_id = 32;
    st.mission.context = null;
    const pedido = (await ask('oi', 32)).body; // sem contexto: pergunta, não gasta
    assert.equal(pedido.needs_context, true);
    assert.equal(pedido.uses_left, 4);
    await call('PATCH', '/api/missions/7/context', { context: 'Outro contexto.' }, { user: 32 });
    await call('PATCH', '/api/missions/7/context', { context: 'Mais um.' }, { user: 32 });
    const depois = (await ask('oi', 32)).body;
    assert.equal(depois.source, 'ai');
    assert.equal(depois.uses_left, pedido.uses_left - 1);
  });

  test('negado: 6.ª gravação do contexto no dia: 429 calmo, nada gravado', async () => {
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await call('PATCH', '/api/missions/7/context', { context: `contexto ${i}` }, { user: 1 })).status, 200, `gravação ${i + 1}`);
    }
    st.queries = [];
    const sexta = await call('PATCH', '/api/missions/7/context', { context: 'mais uma' });
    assert.equal(sexta.status, 429);
    assert.equal(sexta.body.code, 'context_limit');
    assert.equal(sexta.body.error, 'Você já mudou a descrição 5 vezes hoje. Amanhã dá para mudar de novo.');
    assert.equal(st.queries.some((q) => /^UPDATE missions m SET context/.test(q.text)), false);
  });

  test('o teto é por pessoa e só conta o que foi gravado (404, 400 e crise não contam)', async () => {
    for (let i = 0; i < 6; i += 1) await call('PATCH', '/api/missions/7/context', { context: 'x' }, { user: 2 }); // 404: não participa
    await call('PATCH', '/api/missions/7/context', { context: 'a'.repeat(281) });
    await call('PATCH', '/api/missions/7/context', { context: 'quero me matar' });
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await call('PATCH', '/api/missions/7/context', { context: `ok ${i}` })).status, 200, `gravação ${i + 1}`);
    }
  });

  test('negado: o pedido de contexto não entra em loop: depois de gravar (até vazio), a próxima pergunta vai à IA', async () => {
    st.mission.user_id = 31;
    const primeira = await ask('o que pesquisar?', 31);
    assert.equal(primeira.body.needs_context, true);
    await call('PATCH', '/api/missions/7/context', { context: '' }, { user: 31 }); // gravou vazio
    const segunda = await ask('o que pesquisar?', 31);
    assert.equal(segunda.body.needs_context, undefined);
    assert.equal(segunda.body.source, 'ai');
    // Uma vez só: sem nova gravação e ainda sem contexto, volta a pedir.
    assert.equal((await ask('e agora?', 31)).body.needs_context, true);
  });

  test('negado: missão de outra pessoa ou inexistente: 404; sem login: 401', async () => {
    assert.equal((await call('PATCH', '/api/missions/7/context', { context: 'x' }, { user: 2 })).status, 404);
    assert.equal((await call('PATCH', '/api/missions/abc/context', { context: 'x' })).status, 404);
    assert.equal((await call('PATCH', '/api/missions/7/context', { context: 'x' }, { token: null })).status, 401);
  });

  test('negado: crise no contexto: nada gravado nem enviado ao banco', async () => {
    const res = await call('PATCH', '/api/missions/7/context', { context: 'quero me matar' });
    assert.equal(res.status, 200);
    assert.equal(res.body.crisis, true);
    assert.equal(res.body.saved, false);
    assert.equal(res.body.message, 'A descrição não foi guardada. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.');
    assert.equal(st.queries.some((q) => q.params.some((p) => typeof p === 'string' && p.includes('matar'))), false);
  });

  test('negado: longo demais, não texto, sem o campo: 400; vazio apaga (null)', async () => {
    assert.equal((await call('PATCH', '/api/missions/7/context', { context: 'a'.repeat(281) })).body.code, 'context_too_long');
    assert.equal((await call('PATCH', '/api/missions/7/context', { context: 12 })).body.code, 'invalid_context');
    assert.equal((await call('PATCH', '/api/missions/7/context', {})).status, 400);
    assert.equal((await call('PATCH', '/api/missions/7/context', { context: 'é'.repeat(280) })).status, 200);
    const empty = await call('PATCH', '/api/missions/7/context', { context: '   ' });
    assert.equal(empty.body.context, null);
  });

  test('antes da 021: 503 calmo (gravar e criar com contexto)', async () => {
    st.before021 = true;
    const res = await call('PATCH', '/api/missions/7/context', { context: 'Faço um app.' });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'context_unavailable');
    const create = await call('POST', '/api/missions', { title: 'Ler', category: 'aprendizagem', context: 'Faço um app.' });
    assert.equal(create.status, 503);
    assert.equal(create.body.code, 'context_unavailable');
    const semContexto = await call('POST', '/api/missions', { title: 'Ler', category: 'aprendizagem' });
    assert.equal(semContexto.status, 201, 'sem contexto, criar continua igual');
  });

  test('criar com contexto: entra no INSERT; crise no contexto não cria', async () => {
    const ok = await call('POST', '/api/missions', { title: 'Ler', category: 'aprendizagem', context: 'Faço um app.' });
    assert.equal(ok.status, 201);
    assert.match(st.inserts[0].text, /, context \)/);
    st.inserts = [];
    const crise = await call('POST', '/api/missions', { title: 'Ler', category: 'aprendizagem', context: 'quero me matar' });
    assert.equal(crise.body.crisis, true);
    assert.equal(st.inserts.length, 0);
  });

  test('exclusão de conta: o contexto de quem saiu não passa ao parceiro (mesmo WHERE da troca)', () => {
    const step = ACCOUNT_DELETION_STEPS.find((s) => s.name === 'contexto_das_missoes_passadas');
    const transfer = norm(ACCOUNT_DELETION_STEPS.find((s) => s.name === 'missoes_passadas_ao_parceiro').sql);
    const sql = norm(step.sql);
    assert.match(sql, /^UPDATE missions SET context = NULL WHERE /);
    assert.equal(sql.slice(sql.indexOf(' WHERE ')), transfer.slice(transfer.indexOf(' WHERE ')));
    assert.deepEqual(step.missingCodes, ['42703']);
  });

  test('a janela do dia do teto é a mesma do contador do assistente', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'assistant.js'), 'utf8');
    assert.match(src, /function chaveDeUso\(userId\) \{\s*return dayKey\(userId\);/);
    assert.equal(dayKey(5, new Date('2026-12-01T23:59:00Z')), '5:2026-12-01');
  });

  test('migração 021: só acrescenta, até 280', () => {
    const code = fs.readFileSync(path.join(__dirname, '..', 'migrations', '021_mission_context.sql'), 'utf8').replace(/--[^\n]*/g, '');
    assert.match(code, /ADD COLUMN IF NOT EXISTS context VARCHAR\(280\)/);
    assert.doesNotMatch(code, /\b(DROP|UPDATE|DELETE)\b/i);
    assert.match(code, /'021_mission_context'/);
  });

  // ---------- Dia livre ----------

  test('dia livre do print (ter/qui/sáb, Dia 1): o assistente usa o MESMO cálculo da sequência', async () => {
    // Começou segunda 30/11 às 22:00 (UTC). Agora 01/12 às 02:30 UTC:
    // em Lisboa já é terça; em São Paulo ainda é segunda (23:30).
    const now = new Date('2026-12-01T02:30:00Z');
    const m = { ...st.mission, started_at: new Date('2026-11-30T22:00:00Z'), mission_weekdays: [2, 4, 6] };
    const fakeDb = (clock) => ({ query: async () => ({ rows: [clock] }) });
    const semHorario = await missionDayContext(m, 1, fakeDb({ reminder_time: null, timezone: null }), now);
    assert.equal(semHorario.dayNumber, 2);
    assert.equal(isFreeDay(semHorario), false);
    const zone = await missionDayContext(m, 1, fakeDb({ reminder_time: '20:00', timezone: 'Europe/Lisbon' }), now);
    assert.equal(zone.dayNumber, 2);
    assert.equal(isFreeDay(zone), false);
    // O aparelho vence o fuso gravado: em São Paulo ainda é segunda, Dia 1, livre.
    const aparelho = await missionDayContext(
      m, 1, fakeDb({ reminder_time: '20:00', timezone: 'Europe/Lisbon' }), now, 'America/Sao_Paulo'
    );
    assert.equal(aparelho.dayNumber, 1);
    assert.equal(isFreeDay(aparelho), true);
  });

  test('o assistente e a sequência importam a mesma função (sem cópia do cálculo)', () => {
    const assistant = fs.readFileSync(path.join(__dirname, '..', 'routes', 'assistant.js'), 'utf8');
    const checkins = fs.readFileSync(path.join(__dirname, '..', 'routes', 'checkins.js'), 'utf8');
    assert.match(assistant, /require\('\.\.\/lib\/mission-today'\)/);
    assert.match(checkins, /require\('\.\.\/lib\/mission-today'\)/);
    assert.doesNotMatch(assistant, /missionDayContextFor\(/);
    assert.doesNotMatch(checkins, /function (dayContextFor|reminderClock|missionDayContext)\(/);
  });

  test('negado: dia livre com a IA fora: a reserva não manda fazer a tarefa', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    st.mission.context = 'Faço um app.';
    st.mission.started_at = new Date(Date.now() - 3 * 3600 * 1000);
    const today = new Date().getDay() || 7;
    st.mission.mission_weekdays = [1, 2, 3, 4, 5, 6, 7].filter((d) => d !== today).slice(0, 3);
    const res = await ask('o que faço?');
    assert.match(res.body.answer, /^Hoje é dia livre na sua missão/);
    assert.doesNotMatch(res.body.answer, /\bFeche\b/);
  });

  // ---------- Tempo ----------

  test('a IA não responde: a reserva sai no tempo total, sem repetir, e a vaga volta', async () => {
    st.mission.context = 'Faço um app.';
    st.mission.context = null;
    const antes = (await ask('quanto falta?')).body.uses_left;
    st.mission.context = 'Faço um app.';
    reply = 'hang';
    const t0 = Date.now();
    const res = await ask('o que faço?');
    const ms = Date.now() - t0;
    assert.equal(res.body.fallback_reason, 'ai_unavailable');
    assert.ok(ms < 3000, `demorou ${ms} ms`);
    assert.equal(sent.length, 1, 'uma tentativa só');
    assert.equal(res.body.uses_left, antes, 'a vaga volta');
  });

  test('negado: 429 (sem crédito): reserva na hora, sem repetir, vaga volta', async () => {
    st.mission.context = 'Faço um app.';
    st.mission.context = null;
    const antes = (await ask('quanto falta?')).body.uses_left;
    st.mission.context = 'Faço um app.';
    sent.length = 0;
    reply = { status: 429, raw: JSON.stringify({ error: { type: 'insufficient_quota' } }) };
    const res = await ask('o que faço?');
    assert.equal(res.body.fallback_reason, 'ai_unavailable');
    assert.equal(sent.length, 1);
    assert.equal(res.body.uses_left, antes, 'a vaga volta');
  });
});
