// Opiniões de quem usa o Nexus (Parte 8, 13/12). Banco simulado.
// Casos negados: sem login, vazio, longo, crise, tipo errado, limite do dia,
// quem não é admin a ler ou apagar, e a limpeza de 180 dias.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const feedbackRouter = require('../routes/feedback');
const { sweepFeedback, FEEDBACK_DIAS } = feedbackRouter;

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

const state = { queries: [], inseridos: [], contagem: 0, linhas: [] };
function handle(sql, params = []) {
  const text = normalize(sql);
  state.queries.push({ text, params });
  if (/^SELECT COUNT\(\*\)::int AS n FROM feedback/i.test(text)) return { rows: [{ n: state.contagem }] };
  if (/^INSERT INTO feedback \(user_id, kind, texto\) VALUES/i.test(text)) {
    state.inseridos.push({ params });
    return { rows: [{ id: 55 }] };
  }
  if (/^DELETE FROM feedback WHERE created_at/i.test(text)) return { rowCount: 3 };
  if (/^SELECT id, kind, texto, created_at FROM feedback/i.test(text)) return { rows: state.linhas };
  if (/^DELETE FROM feedback WHERE id = \$1/i.test(text)) {
    const id = Number(params[0]);
    if (id !== 55) return { rows: [] };
    return { rows: [{ id: 55 }] };
  }
  return { rows: [] };
}

const app = express();
app.use(express.json());
app.use('/api/feedback', feedbackRouter);
let server;
let baseUrl;
const token = (id) => jwt.sign({ userId: id }, process.env.JWT_SECRET);

async function chamar(metodo, caminho, user, corpo) {
  const r = await fetch(baseUrl + caminho, {
    method: metodo,
    headers: { ...(user ? { Authorization: `Bearer ${token(user)}` } : {}), 'Content-Type': 'application/json' },
    body: corpo === undefined ? undefined : JSON.stringify(corpo)
  });
  const texto = await r.text();
  return { status: r.status, body: texto ? JSON.parse(texto) : {} };
}

describe('opiniões (feedback)', { concurrency: 1 }, () => {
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
    state.inseridos = [];
    state.contagem = 0;
    state.linhas = [];
  });

  test('sem login: 401 e nada gravado', async () => {
    const r = await chamar('POST', '/api/feedback', null, { texto: 'oi' });
    assert.equal(r.status, 401);
    assert.equal(state.inseridos.length, 0);
  });

  test('vazio ou só espaços: 400', async () => {
    const r = await chamar('POST', '/api/feedback', 2, { texto: '   ' });
    assert.equal(r.status, 400);
    assert.equal(state.inseridos.length, 0);
  });

  test('acima de 1000: 400 sem gravar', async () => {
    const r = await chamar('POST', '/api/feedback', 2, { texto: 'x'.repeat(1001) });
    assert.equal(r.status, 400);
    assert.equal(state.inseridos.length, 0);
  });

  test('crise: ajuda e nada gravado', async () => {
    const r = await chamar('POST', '/api/feedback', 2, { texto: 'quero me matar' });
    assert.equal(r.status, 200);
    assert.equal(r.body.crisis, true);
    assert.equal(state.inseridos.length, 0);
  });

  test('tipo fora da lista: 400', async () => {
    const r = await chamar('POST', '/api/feedback', 2, { texto: 'oi', kind: 'outro' });
    assert.equal(r.status, 400);
    assert.equal(state.inseridos.length, 0);
  });

  test('envia aparado: 201', async () => {
    const r = await chamar('POST', '/api/feedback', 2, { texto: '  gostei do Hoje  ', kind: 'elogio' });
    assert.equal(r.status, 201);
    assert.equal(state.inseridos[0].params[2], 'gostei do Hoje');
  });

  test('6.ª em 24 h: 429 calmo, com trava por pessoa', async () => {
    state.contagem = 5;
    const r = await chamar('POST', '/api/feedback', 2, { texto: 'mais uma' });
    assert.equal(r.status, 429);
    assert.match(r.body.error, /5 opiniões hoje/);
    assert.equal(state.inseridos.length, 0);
    assert.ok(state.queries.some((x) => /pg_advisory_xact_lock/.test(x.text)), 'falta a trava por pessoa');
    assert.ok(state.queries.some((x) => /interval '24 hours'/.test(x.text)), 'a janela tem de ser de 24 h');
    assert.ok(state.queries.some((x) => x.text === 'ROLLBACK'), 'a transação tem de desfazer');
  });

  test('lista do admin: só admin; sem e-mail', async () => {
    state.linhas = [{ id: 55, kind: 'sugestao', texto: 'uma ideia', created_at: new Date() }];
    const negado = await chamar('GET', '/api/feedback/admin', 2);
    assert.equal(negado.status, 403);
    const r = await chamar('GET', '/api/feedback/admin', 1);
    assert.equal(r.status, 200);
    assert.equal(r.body.feedback[0].id, '55');
    assert.ok(state.queries.some((x) => /^DELETE FROM feedback WHERE created_at/i.test(x.text)), 'a leitura do admin também limpa os 180 dias');
    assert.equal(Object.prototype.hasOwnProperty.call(r.body.feedback[0], 'email'), false);
  });

  test('apagar: só admin, e id tem de existir', async () => {
    assert.equal((await chamar('DELETE', '/api/feedback/admin/55', 2)).status, 403);
    assert.equal((await chamar('DELETE', '/api/feedback/admin/999', 1)).status, 404);
    const r = await chamar('DELETE', '/api/feedback/admin/55', 1);
    assert.equal(r.status, 200);
    assert.equal(r.body.deleted, true);
  });

  test('limpeza de 180 dias roda com o prazo certo', async () => {
    const apagadas = await sweepFeedback({ query: async (sql, params) => { state.queries.push({ text: normalize(sql), params }); return { rowCount: 2 }; } });
    assert.equal(apagadas, 2);
    const q = state.queries[state.queries.length - 1];
    assert.match(q.text, /DELETE FROM feedback WHERE created_at < NOW\(\) - make_interval\(days => \$1\)/);
    assert.equal(q.params[0], FEEDBACK_DIAS);
    assert.equal(FEEDBACK_DIAS, 180);
  });

  test('nada daqui vai para a IA', () => {
    const fonte = fs.readFileSync(path.join(__dirname, '..', 'routes', 'feedback.js'), 'utf8');
    const codigo = fonte.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(codigo, /anthropic|openai|assistant|grande-irmao/i);
  });
});
