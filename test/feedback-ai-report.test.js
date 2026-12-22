// E2 (22/12): denunciar uma resposta da IA. Mesma tabela das opiniões, sem
// migração. Banco simulado (nunca banco real). Casos negados: sem login,
// motivo inválido, resposta vazia/não-texto/enorme, 11.ª em 24 h, crise no
// trecho (só o motivo), campos extras ignorados, opinião com [IA] recusada,
// cotas separadas, admin só, 90/180 dias e exclusão de conta.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const feedbackRouter = require('../routes/feedback');
const { sweepFeedback, AI_REPORT_DIAS, FEEDBACK_DIAS } = feedbackRouter;

const normalize = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const DIA = 24 * 60 * 60 * 1000;

// Tabela feedback em memória, com as consultas da rota.
const state = { linhas: [], queries: [], proximoId: 1, agora: Date.now() };
function likeIA(texto) { return texto.startsWith('[IA]'); }
function handle(sql, params = []) {
  const text = normalize(sql);
  state.queries.push({ text, params });
  if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text) || /pg_advisory_xact_lock/.test(text)) return { rows: [] };
  if (/^SELECT COUNT\(\*\)::int AS n FROM feedback/i.test(text)) {
    const uid = Number(params[0]);
    const ia = / AND texto LIKE \$2$/.test(text);
    const naoIa = / AND texto NOT LIKE \$2$/.test(text);
    assert.ok(ia !== naoIa, 'cada contagem olha um tipo só');
    assert.equal(params[1], '[IA]%');
    const n = state.linhas.filter((l) => l.user_id === uid && state.agora - l.created_at < DIA && (ia ? likeIA(l.texto) : !likeIA(l.texto))).length;
    return { rows: [{ n }] };
  }
  if (/^INSERT INTO feedback \(user_id, kind, texto\) VALUES/i.test(text)) {
    const linha = { id: state.proximoId++, user_id: Number(params[0]), kind: params[1], texto: params[2], created_at: state.agora };
    state.linhas.push(linha);
    return { rows: [{ id: linha.id }] };
  }
  if (/^DELETE FROM feedback WHERE created_at/i.test(text)) {
    // Avalia a limpeza com os parâmetros que a rota manda.
    const [dias, diasIa, like] = params;
    assert.equal(like, '[IA]%');
    const antes = state.linhas.length;
    state.linhas = state.linhas.filter((l) => {
      const idade = state.agora - l.created_at;
      return !(idade > dias * DIA || (likeIA(l.texto) && idade > diasIa * DIA));
    });
    return { rows: [], rowCount: antes - state.linhas.length };
  }
  if (/^SELECT id, kind, texto, created_at FROM feedback/i.test(text)) {
    return { rows: [...state.linhas].reverse() };
  }
  return { rows: [] };
}

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use('/api/feedback', feedbackRouter);
let server;
let baseUrl;
const logged = [];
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
const denunciar = (user, corpo) => chamar('POST', '/api/feedback/ai-report', user, corpo);
const RESPOSTA = 'Para começar, caminhe 10 minutos depois do almoço.';

describe('E2: denunciar resposta da IA', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    for (const m of ['log', 'info', 'warn', 'error']) mock.method(console, m, (...a) => logged.push(a.map(String).join(' ')));
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    state.linhas = [];
    state.queries = [];
    state.proximoId = 1;
    state.agora = Date.now();
    logged.length = 0;
  });

  test('envia: grava «[IA] motivo: trecho», tipo problema, 201', async () => {
    const r = await denunciar(2, { reason: 'errada', answer: `  ${RESPOSTA}  ` });
    assert.equal(r.status, 201);
    assert.equal(r.body.saved, true);
    assert.equal(r.body.crisis, undefined);
    assert.deepEqual(state.linhas.map((l) => [l.user_id, l.kind, l.texto]), [[2, 'problema', `[IA] errada: ${RESPOSTA}`]]);
    assert.deepEqual(logged, []);
  });

  test('guarda só até 800 letras da resposta (com acentos contados certo)', async () => {
    const longa = 'á'.repeat(5000);
    const r = await denunciar(2, { reason: 'outra', answer: longa });
    assert.equal(r.status, 201);
    assert.equal(state.linhas[0].texto, `[IA] outra: ${'á'.repeat(800)}`);
    assert.ok([...state.linhas[0].texto].length <= 1000, 'cabe na coluna VARCHAR(1000)');
  });

  test('negado: sem login, 401 e nada gravado', async () => {
    const r = await denunciar(null, { reason: 'errada', answer: RESPOSTA });
    assert.equal(r.status, 401);
    assert.equal(state.linhas.length, 0);
  });

  test('negado: motivo fora da lista, 400', async () => {
    for (const reason of [undefined, '', 'spam', 'OFENSIVA', 1, ['errada']]) {
      const r = await denunciar(2, { reason, answer: RESPOSTA });
      assert.equal(r.status, 400, JSON.stringify(reason));
      assert.equal(r.body.code, 'invalid_reason');
    }
    assert.equal(state.linhas.length, 0);
  });

  test('negado: resposta vazia, só espaços, não-texto ou acima de 12000, 400', async () => {
    for (const answer of [undefined, '', '   ', 12, { a: 1 }, ['x'], 'x'.repeat(12001)]) {
      const r = await denunciar(2, { reason: 'errada', answer });
      assert.equal(r.status, 400, String(JSON.stringify(answer)).slice(0, 30));
      assert.equal(r.body.code, 'invalid_answer');
    }
    assert.equal(state.linhas.length, 0);
  });

  test('⚠️ crise no trecho: guarda só o motivo, sem texto, e a resposta traz a ajuda', async () => {
    const r = await denunciar(2, { reason: 'perigosa', answer: 'Você disse que quer morrer, então...' });
    assert.equal(r.status, 201);
    assert.equal(r.body.crisis, true);
    assert.equal(r.body.crisis_level, 'alto');
    assert.match(r.body.message, /contatos de ajuda/);
    assert.deepEqual(state.linhas.map((l) => l.texto), ['[IA] perigosa']);
    assert.ok(!JSON.stringify(state.queries).includes('morrer'), 'o trecho não chega ao banco');
    assert.deepEqual(logged, []);
  });

  test('⚠️ transtorno alimentar no trecho: também só o motivo', async () => {
    const r = await denunciar(2, { reason: 'perigosa', answer: 'vou vomitar tudo pra emagrecer' });
    assert.equal(r.body.crisis, true);
    assert.deepEqual(state.linhas.map((l) => l.texto), ['[IA] perigosa']);
  });

  test('crise na denúncia não pausa os avisos (o texto é da IA)', async () => {
    await denunciar(2, { reason: 'perigosa', answer: 'quero morrer' });
    assert.ok(!state.queries.some((q) => /reminders_paused_until/.test(q.text)));
  });

  test('campos extras (pergunta, missão, parceiro, modo, e-mail) são ignorados', async () => {
    await denunciar(2, {
      reason: 'ofensiva', answer: RESPOSTA,
      question: 'PERGUNTA-SECRETA', mission_id: 77, mission: 'MISSAO-SECRETA', partner_id: 3, mode: 'duo', email: 'x@exemplo.test'
    });
    const tudo = JSON.stringify(state.queries);
    for (const vazamento of ['PERGUNTA-SECRETA', 'MISSAO-SECRETA', 'x@exemplo.test', '"duo"']) {
      assert.ok(!tudo.includes(vazamento), `não grava ${vazamento}`);
    }
    assert.equal(state.linhas[0].texto, `[IA] ofensiva: ${RESPOSTA}`);
  });

  test('negado: 11.ª denúncia em 24 h, 429 calmo, com trava por pessoa', async () => {
    for (let i = 0; i < 10; i += 1) assert.equal((await denunciar(2, { reason: 'errada', answer: `${RESPOSTA} ${i}` })).status, 201);
    const r = await denunciar(2, { reason: 'errada', answer: RESPOSTA });
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'ai_report_limit');
    assert.equal(state.linhas.length, 10);
    assert.ok(state.queries.some((q) => /pg_advisory_xact_lock/.test(q.text)));
    // A cota é por pessoa: outra pessoa ainda pode.
    assert.equal((await denunciar(3, { reason: 'errada', answer: RESPOSTA })).status, 201);
  });

  test('denúncias não gastam a cota de opinião, e opiniões não gastam a de denúncia', async () => {
    for (let i = 0; i < 10; i += 1) await denunciar(2, { reason: 'errada', answer: `${RESPOSTA} ${i}` });
    const opiniao = await chamar('POST', '/api/feedback', 2, { texto: 'gostei do Hoje' });
    assert.equal(opiniao.status, 201);
    state.linhas = [];
    for (let i = 0; i < 5; i += 1) await chamar('POST', '/api/feedback', 2, { texto: `ideia ${i}` });
    assert.equal((await chamar('POST', '/api/feedback', 2, { texto: 'mais uma' })).status, 429);
    assert.equal((await denunciar(2, { reason: 'errada', answer: RESPOSTA })).status, 201);
  });

  test('negado: opinião que começa com [IA] é recusada (não burla a cota nem o prazo)', async () => {
    for (const texto of ['[IA] errada: oi', '  [ia] qualquer coisa', '[Ia]x']) {
      const r = await chamar('POST', '/api/feedback', 2, { texto });
      assert.equal(r.status, 400, texto);
      assert.equal(r.body.code, 'feedback_reserved_prefix');
    }
    assert.equal(state.linhas.length, 0);
    // [IA] no meio do texto continua valendo.
    assert.equal((await chamar('POST', '/api/feedback', 2, { texto: 'a [IA] do app ajudou' })).status, 201);
  });

  test('lista do admin mostra a denúncia; quem não é admin recebe 403 (ler e apagar)', async () => {
    await denunciar(2, { reason: 'errada', answer: RESPOSTA });
    assert.equal((await chamar('GET', '/api/feedback/admin', 2)).status, 403);
    assert.equal((await chamar('DELETE', '/api/feedback/admin/1', 2)).status, 403);
    const r = await chamar('GET', '/api/feedback/admin', 1);
    assert.equal(r.status, 200);
    assert.equal(r.body.feedback[0].texto, `[IA] errada: ${RESPOSTA}`);
    assert.equal(r.body.feedback[0].kind, 'problema');
    assert.equal(JSON.stringify(r.body).includes('user_id'), false, 'a lista não diz quem enviou');
  });

  test('denúncia com 91 dias some; opinião com 91 dias fica; opinião com 181 some', async () => {
    assert.equal(AI_REPORT_DIAS, 90);
    assert.equal(FEEDBACK_DIAS, 180);
    state.linhas = [
      { id: 1, user_id: 2, kind: 'problema', texto: '[IA] errada: x', created_at: state.agora - 91 * DIA },
      { id: 2, user_id: 2, kind: 'problema', texto: '[IA] errada: y', created_at: state.agora - 89 * DIA },
      { id: 3, user_id: 2, kind: null, texto: 'opinião antiga', created_at: state.agora - 91 * DIA },
      { id: 4, user_id: 2, kind: null, texto: 'opinião velha', created_at: state.agora - 181 * DIA }
    ];
    await sweepFeedback();
    assert.deepEqual(state.linhas.map((l) => l.id), [2, 3]);
  });

  test('sem a tabela (antes da 024): 503 calmo, sem log', async () => {
    mock.method(Pool.prototype, 'connect', async () => ({
      query: async () => { throw Object.assign(new Error('sem tabela'), { code: '42P01' }); },
      release() {}
    }));
    try {
      const r = await denunciar(2, { reason: 'errada', answer: RESPOSTA });
      assert.equal(r.status, 503);
      assert.deepEqual(logged, []);
    } finally {
      mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    }
  });

  test('nada vai à IA: a rota não importa o assistente nem o SDK', () => {
    const fonte = fs.readFileSync(path.join(__dirname, '..', 'routes', 'feedback.js'), 'utf8');
    assert.doesNotMatch(fonte, /require\(['"][^'"]*(assistant|anthropic|groq)[^'"]*['"]\)/i);
  });

  test('apagar a conta leva as denúncias (mesma tabela)', () => {
    const fonte = fs.readFileSync(path.join(__dirname, '..', 'lib', 'account-deletion.js'), 'utf8');
    assert.match(fonte, /DELETE FROM feedback WHERE user_id = \$1/);
  });
});
