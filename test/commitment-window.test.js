// «Quando e onde» do contrato (Parte 5, 13/12): texto livre opcional, até 120
// letras, nunca GPS; o parceiro NÃO vê; o Grande Irmão do Duo não recebe a
// janela; o push não leva o texto. Banco simulado.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const missionsRouter = require('../routes/missions');
const assistant = require('../routes/assistant');
const { buildDuoMissionContext } = require('../routes/assistant-duo');
const { hideCommitmentWindow } = require('../lib/mission-public');
const { generateNotification } = require('../vertice');

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

const state = { queries: [], missoes: new Map(), proximoId: 100 };
function handle(sql, params = []) {
  const text = normalize(sql);
  state.queries.push({ text, params });
  if (/^INSERT INTO missions/i.test(text)) {
    const id = state.proximoId++;
    const missao = { id, user_id: params[0], title: params[1], status: 'waiting', commitment_window: params[7] };
    state.missoes.set(id, missao);
    return { rows: [missao] };
  }
  if (/^UPDATE missions SET status = 'active'/i.test(text)) {
    const m = state.missoes.get(params[2]) || { id: params[2], user_id: 1 };
    Object.assign(m, { status: 'active', started_at: params[0], ends_at: params[1], duration_days: params[3] });
    return { rows: [m] };
  }
  if (/^UPDATE missions SET commitment_window/i.test(text)) {
    const m = state.missoes.get(Number(params[0]));
    if (!m || m.user_id !== Number(params[1])) return { rows: [] };
    m.commitment_window = params[2];
    return { rows: [{ commitment_window: m.commitment_window }] };
  }
  if (/^SELECT \* FROM missions/i.test(text)) {
    const m = state.missoes.get(Number(params[0]));
    return { rows: m ? [m] : [] };
  }
  if (/^SELECT m\.\*,/i.test(text)) {
    const m = state.missoes.get(Number(params[0]));
    return { rows: m ? [Object.assign({}, m, { user_name: 'dono', partner_name: 'par' })] : [] };
  }
  if (/FROM users/i.test(text)) return { rows: [{ reminder_time: '08:00', timezone: 'Europe/Lisbon' }] };
  return { rows: [] };
}

const app = express();
app.use(express.json());
app.use('/api/missions', missionsRouter);
let server;
let baseUrl;
const token = (id) => jwt.sign({ userId: id }, process.env.JWT_SECRET);

async function chamar(metodo, caminho, user, corpo) {
  const r = await fetch(baseUrl + caminho, {
    method: metodo,
    headers: { Authorization: `Bearer ${token(user)}`, 'Content-Type': 'application/json' },
    body: corpo === undefined ? undefined : JSON.stringify(corpo)
  });
  const texto = await r.text();
  return { status: r.status, body: texto ? JSON.parse(texto) : {} };
}

const CONTRATO = { title: 'Ler uma página', category: 'aprendizagem', daily_minimum: 'Uma página' };

describe('quando e onde do contrato', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    state.queries = [];
    state.missoes.clear();
    state.proximoId = 100;
  });

  test('cria com a janela aparada', async () => {
    const r = await chamar('POST', '/api/missions', 1, { ...CONTRATO, commitment_window: '  terças às 20h, na biblioteca  ' });
    assert.equal(r.status, 201);
    const inserir = state.queries.find((q) => /^INSERT INTO missions/i.test(q.text));
    assert.equal(inserir.params[7], 'terças às 20h, na biblioteca');
  });

  test('nega mais de 120 letras (nada gravado)', async () => {
    const r = await chamar('POST', '/api/missions', 1, { ...CONTRATO, commitment_window: 'x'.repeat(121) });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'commitment_window_too_long');
    assert.equal(state.queries.filter((q) => /^INSERT INTO missions/i.test(q.text)).length, 0);
  });

  test('crise na janela: responde a ajuda e não grava', async () => {
    const r = await chamar('POST', '/api/missions', 1, { ...CONTRATO, commitment_window: 'quero me matar' });
    assert.equal(r.status, 200);
    assert.equal(r.body.crisis, true);
    assert.equal(state.queries.filter((q) => /^INSERT INTO missions/i.test(q.text)).length, 0);
  });

  test('PATCH: só o dono edita; parceiro e estranho recebem 404', async () => {
    state.missoes.set(7, { id: 7, user_id: 1, title: 'Ler', status: 'active', commitment_window: null });
    const dono = await chamar('PATCH', '/api/missions/7/commitment-window', 1, { commitment_window: 'quarta às 19h, na biblioteca' });
    assert.equal(dono.status, 200);
    assert.equal(dono.body.saved, true);
    assert.equal(dono.body.commitment_window, 'quarta às 19h, na biblioteca');
    const parceiro = await chamar('PATCH', '/api/missions/7/commitment-window', 2, { commitment_window: 'outro lugar' });
    assert.equal(parceiro.status, 404);
    const estranho = await chamar('PATCH', '/api/missions/7/commitment-window', 3, { commitment_window: 'outro lugar' });
    assert.equal(estranho.status, 404);
    assert.equal(state.missoes.get(7).commitment_window, 'quarta às 19h, na biblioteca');
  });

  test('PATCH: crise não grava; mais de 120 recusa', async () => {
    state.missoes.set(7, { id: 7, user_id: 1, title: 'Ler', status: 'active', commitment_window: 'original' });
    const crise = await chamar('PATCH', '/api/missions/7/commitment-window', 1, { commitment_window: 'sinto que sou um peso' });
    assert.equal(crise.body.crisis, true);
    assert.equal(state.missoes.get(7).commitment_window, 'original');
    const longo = await chamar('PATCH', '/api/missions/7/commitment-window', 1, { commitment_window: 'y'.repeat(121) });
    assert.equal(longo.status, 400);
    assert.equal(state.missoes.get(7).commitment_window, 'original');
    const apagar = await chamar('PATCH', '/api/missions/7/commitment-window', 1, { commitment_window: '   ' });
    assert.equal(apagar.body.commitment_window, null);
  });

  test('GET detalhe: o dono vê a janela e o parceiro não', async () => {
    state.missoes.set(7, { id: 7, user_id: 1, title: 'Ler', status: 'active', commitment_window: 'na biblioteca', started_at: new Date().toISOString() });
    const dono = await chamar('GET', '/api/missions/7', 1);
    assert.equal(dono.body.commitment_window, 'na biblioteca');
    const parceiro = await chamar('GET', '/api/missions/7', 2);
    assert.equal(parceiro.status, 200);
    assert.equal(Object.prototype.hasOwnProperty.call(parceiro.body, 'commitment_window'), false);
  });

  test('hideCommitmentWindow: dono mantém, parceiro perde, nulo é seguro', () => {
    const missao = { id: 1, user_id: 5, commitment_window: 'onde' };
    assert.equal(hideCommitmentWindow(missao, 5).commitment_window, 'onde');
    assert.equal(hideCommitmentWindow(missao, 6).commitment_window, undefined);
    assert.equal(hideCommitmentWindow(null, 5), null);
    // A descrição e o plano seguem a mesma regra; sem saber quem lê, não sai.
    const cheia = { id: 1, user_id: 5, title: 'Ler', context: 'descricao', description: 'antiga', urge_plan: 'plano', commitment_window: 'onde' };
    assert.deepEqual(hideCommitmentWindow(cheia, 5), cheia);
    assert.deepEqual(hideCommitmentWindow(cheia, 6), { id: 1, user_id: 5, title: 'Ler' });
    assert.deepEqual(hideCommitmentWindow(cheia, undefined), { id: 1, user_id: 5, title: 'Ler' });
  });

  test('Grande Irmão: Solo leva a janela; Duo não leva', () => {
    const missao = { title: 'Ler', category: 'aprendizagem', mode: 'parceiro', partner_id: 2, commitment_window: 'na biblioteca de Alfama' };
    const solo = assistant.buildMissionContext(missao, 'como leio melhor?');
    assert.ok(solo.includes('na biblioteca de Alfama'), 'o Solo continua com a janela');
    const duo = buildDuoMissionContext(missao, 'como leio melhor?');
    assert.ok(!duo.includes('na biblioteca de Alfama'), 'o Duo não pode levar a janela');
    assert.ok(duo.includes('janela: nao se aplica'));
  });

  test('push: o texto da janela não entra na notificação', () => {
    for (const categoria of ['habito', 'criatividade']) {
      const { body } = generateNotification({ mode: 'solo', category: categoria, dayNumber: 5, streak: 2, userDoneToday: false, commitmentWindow: 'na biblioteca de Alfama' });
      assert.ok(!body.includes('na biblioteca de Alfama'), 'a janela vazou no push de ' + categoria);
    }
  });
});
