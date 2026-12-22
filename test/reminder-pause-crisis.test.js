// Pausa dos avisos por 24 h quando o filtro de crise dispara (PR 86).
// Casos negados (Dédalo, 22/12), com banco simulado (nunca banco real):
//   (a) crise em cada ponto do filtro grava a pausa da própria pessoa;
//   (b) sem crise, nenhuma pausa;
//   (c) falha ao gravar a pausa: a resposta de crise sai igual, nada vai para
//       o log e o texto não chega ao banco;
//   (d) a gravação usa GREATEST: nunca encurta uma pausa maior.
// O agendador (e) fica em test/reminder-pause-sweep.test.js.
const { describe, test, mock, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { isPauseSql } = require('./helpers/reminder-pause-db');
const { NOTE_CONSENT_SQL, consentRows } = require('./helpers/note-consent-db');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';
delete process.env.ANTHROPIC_API_KEY; // nada sai para a IA

const { errorHandler } = require('../lib/error-handler');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use('/api/missions', require('../routes/missions'));
app.use('/api/checkins', require('../routes/checkins'));
app.use('/api/messages', require('../routes/messages'));
app.use('/api/communities', require('../routes/communities'));
app.use('/api/assistant/duo', require('../routes/assistant-duo'));
app.use('/api/assistant', require('../routes/assistant'));
app.use('/api/feedback', require('../routes/feedback'));
app.use('/api/community-missions', require('../routes/community-missions'));
app.use(errorHandler);

// Banco simulado: anota cada consulta e, à parte, cada pausa gravada.
const db = { queries: [], pauses: [], failPause: false, adult: true };

function resetDb() {
  db.queries = [];
  db.pauses = [];
  db.failPause = false;
  db.adult = true;
}

const normalize = (sql) => String(sql).replace(/\s+/g, ' ').trim();

function missionRow() {
  return {
    id: 10, user_id: 1, partner_id: null, status: 'active', mode: 'solo', title: 'ler',
    proof_mode: 'self_report', started_at: new Date(Date.now() - 60 * 1000).toISOString(),
    duration_days: 30, user_score: 0, partner_score: 0
  };
}

function handle(sql, params = []) {
  if (isPauseSql(sql)) {
    db.pauses.push(params);
    if (db.failPause) {
      // Erro com texto de banco: não pode aparecer em log nem na resposta.
      throw Object.assign(new Error('falha simulada ao gravar a pausa'), { code: '42703' });
    }
    return { rows: [], rowCount: 1 };
  }
  const text = normalize(sql);
  db.queries.push({ text, params });
  if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text)) return { rows: [] };
  if (/adult_confirmed/.test(text)) return { rows: [{ adult_confirmed: db.adult }] };
  if (NOTE_CONSENT_SQL.test(text)) return consentRows(true);
  if (/^INSERT INTO checkins/i.test(text)) {
    return { rows: [{ id: 1, mission_id: 10, user_id: 1, day_number: params[2], completed: true, note: params[3], is_difficult: false }] };
  }
  if (/FROM users/i.test(text)) return { rows: [{ reminder_time: null, timezone: null }] };
  if (/FROM mission_matches/i.test(text)) return { rows: [] };
  if (/FROM missions/i.test(text)) return { rows: [missionRow()] };
  return { rows: [], rowCount: 0 };
}

let logged = [];
function captureConsole() {
  logged = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
    mock.method(console, method, (...args) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' '));
    });
  }
}

let server;
let baseUrl;
const tokenFor = (userId) => jwt.sign({ userId }, process.env.JWT_SECRET);

async function post(path, body, { token = tokenFor(1), method = 'POST' } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

// O texto não chegou a lugar nenhum: consultas, parâmetros nem log.
function assertNowhere(fragment) {
  const needle = fragment.toLowerCase();
  for (const q of db.queries) {
    assert.ok(!q.text.toLowerCase().includes(needle), `o texto entrou no SQL: ${q.text}`);
    assert.ok(!JSON.stringify(q.params ?? []).toLowerCase().includes(needle), `o texto foi para o banco: ${q.text}`);
  }
  for (const params of db.pauses) assert.ok(!JSON.stringify(params).toLowerCase().includes(needle));
  for (const line of logged) assert.ok(!line.toLowerCase().includes(needle), 'o texto apareceu no log');
}

const CRISE = 'hoje eu so quero morrer';
const CALMO = 'hoje correu bem, li dez paginas';

// Cada ponto do filtro de crise que ganhou a pausa no PR 86.
// body(texto) monta o pedido; crisisStatus é o status da resposta de crise.
const PONTOS = [
  { nome: 'check-in (routes/checkins.js)', path: '/api/checkins', body: (t) => ({ mission_id: 10, note: t }), crisisStatus: 201 },
  { nome: 'criar missão (routes/missions.js)', path: '/api/missions', body: (t) => ({ title: t, daily_minimum: '10 minutos' }), crisisStatus: 200 },
  { nome: 'virar missão de parar (routes/missions.js)', path: '/api/missions/10/direction', body: (t) => ({ direction: 'menos', urge_plan: t }), crisisStatus: 200 },
  { nome: 'chat do Duo/Rival (routes/messages.js)', path: '/api/messages', body: (t) => ({ mission_id: 10, content: t }), crisisStatus: 200 },
  { nome: 'opinião (routes/feedback.js)', path: '/api/feedback', body: (t) => ({ texto: t }), crisisStatus: 200 },
  { nome: 'assistente (routes/assistant.js)', path: '/api/assistant/mission', body: (t) => ({ mission_id: 10, question: t }), crisisStatus: 200 },
  { nome: 'assistente da dupla (routes/assistant-duo.js)', path: '/api/assistant/duo/10/ask', body: (t) => ({ question: t }), crisisStatus: 200 },
  { nome: 'maratona (routes/community-missions.js)', path: '/api/community-missions/estudo', body: (t) => ({ title: t, description: '10 minutos' }), crisisStatus: 200 },
  { nome: 'post na comunidade (routes/communities.js)', path: '/api/communities/estudo/posts', body: (t) => ({ content: t }), crisisStatus: 200 },
  { nome: 'comentário na comunidade (routes/communities.js)', path: '/api/communities/estudo/posts/1/comments', body: (t) => ({ content: t }), crisisStatus: 200 },
  // Reconferência do Argos (22/12): pontos que ainda não pausavam.
  { nome: 'contexto da missão (PATCH routes/missions.js)', method: 'PATCH', path: '/api/missions/10/context', body: (t) => ({ context: t }), crisisStatus: 200 },
  { nome: 'quando e onde do contrato (PATCH routes/missions.js)', method: 'PATCH', path: '/api/missions/10/commitment-window', body: (t) => ({ commitment_window: t }), crisisStatus: 200 },
  { nome: 'denúncia de mensagem (routes/messages.js)', path: '/api/messages/5/report', body: (t) => ({ reason: 'outro', details: t }), crisisStatus: 200 },
  // Tema fica fora da porta 18+: só a rota de criar comunidade pausa aqui.
  { nome: 'criar comunidade pelo tema (routes/communities.js)', path: '/api/communities', body: (t) => ({ name: 'Leitura', category: t, description: 'ler juntos' }), crisisStatus: 200 }
];

describe('pausa dos avisos quando o filtro de crise dispara', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({
      query: async (sql, params) => handle(sql, params),
      release() {}
    }));
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    require('../routes/notifications').stopReminderScheduler();
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    resetDb();
    captureConsole();
  });

  afterEach(() => {
    for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
      if (console[method].mock) console[method].mock.restore();
    }
  });

  for (const ponto of PONTOS) {
    test(`(a) crise em ${ponto.nome}: pausa 24 h da própria pessoa, sem o texto`, async () => {
      const res = await post(ponto.path, ponto.body(CRISE), { token: tokenFor(1), method: ponto.method });
      assert.equal(res.status, ponto.crisisStatus);
      assert.equal(res.body.crisis, true);
      assert.ok(db.pauses.length >= 1, 'a pausa não foi gravada');
      // Comunidade e maratona passam também pela porta 18+, que já pausa:
      // a segunda gravação é igual e o GREATEST a torna inofensiva.
      for (const params of db.pauses) assert.deepEqual(params, [1, 24]);
      assertNowhere('morrer');
    });

    test(`(b) sem crise em ${ponto.nome}: nenhuma pausa`, async () => {
      await post(ponto.path, ponto.body(CALMO), { token: tokenFor(1), method: ponto.method });
      assert.deepEqual(db.pauses, []);
    });

    test(`(c) falha ao gravar a pausa em ${ponto.nome}: a ajuda sai igual, sem log`, async () => {
      const normal = await post(ponto.path, ponto.body(CRISE), { token: tokenFor(1), method: ponto.method });
      assert.equal(normal.status, ponto.crisisStatus);
      assert.equal(normal.body.crisis, true);
      resetDb();
      captureConsoleReset();
      db.failPause = true;
      const res = await post(ponto.path, ponto.body(CRISE), { token: tokenFor(1), method: ponto.method });
      assert.ok(db.pauses.length >= 1, 'a pausa foi tentada');
      assert.equal(res.status, normal.status);
      assert.deepEqual(stripVolatile(res.body), stripVolatile(normal.body), 'a resposta de crise mudou com a falha');
      assert.deepEqual(logged, [], 'nada vai para o log');
      assert.ok(!JSON.stringify(res.body).includes('falha simulada'), 'o erro do banco não volta');
      assertNowhere('morrer');
    });
  }

  test('(a) porta 18+ (lib/adult-gate.js): sem 18+, crise pausa uma vez e mostra a ajuda', async () => {
    db.adult = false;
    const res = await post('/api/communities/estudo/posts', { content: CRISE }, { token: tokenFor(4) });
    assert.equal(res.status, 200);
    assert.equal(res.body.crisis, true);
    assert.deepEqual(db.pauses, [[4, 24]]);
    assertNowhere('morrer');
  });

  test('(b) porta 18+: sem 18+ e sem crise, 403 e nenhuma pausa', async () => {
    db.adult = false;
    const res = await post('/api/communities/estudo/posts', { content: CALMO }, { token: tokenFor(4) });
    assert.equal(res.status, 403);
    assert.deepEqual(db.pauses, []);
  });

  // Isaac, 22/12: o aviso calmo de alimentação (crisis: false) NÃO pausa.
  const AVISO_CALMO = 'nao posso comer doce, vou engordar';
  for (const [onde, rota] of [['post', '/api/communities/estudo/posts'], ['comentário', '/api/communities/estudo/posts/1/comments']]) {
    test(`negado: aviso calmo de alimentação no ${onde} não pausa os avisos`, async () => {
      const res = await post(rota, { content: AVISO_CALMO }, { token: tokenFor(1) });
      assert.equal(res.status, 200);
      assert.equal(res.body.crisis, false);
      assert.equal(res.body.crisis_kind, 'alimentar_aviso');
      assert.deepEqual(db.pauses, []);
    });

    test(`crise de alimentação de verdade no ${onde} continua pausando`, async () => {
      const res = await post(rota, { content: 'vou vomitar tudo pra emagrecer' }, { token: tokenFor(1) });
      assert.equal(res.body.crisis, true);
      assert.ok(db.pauses.length >= 1);
      for (const params of db.pauses) assert.deepEqual(params, [1, 24]);
    });
  }

  test('negado: sem login, crise não grava pausa nenhuma (401 antes de tudo)', async () => {
    for (const ponto of PONTOS) {
      const res = await post(ponto.path, ponto.body(CRISE), { token: null, method: ponto.method });
      assert.equal(res.status, 401, ponto.nome);
    }
    assert.deepEqual(db.pauses, []);
  });

  test('a pausa usa o id do token, nunca um id do corpo', async () => {
    await post('/api/feedback', { texto: CRISE, user_id: 2, userId: 2 }, { token: tokenFor(3) });
    assert.deepEqual(db.pauses, [[3, 24]]);
  });
});

// Entre as duas chamadas do caso (c), o console continua espionado: só zera.
function captureConsoleReset() {
  logged = [];
}

// uses_left (assistente) depende do contador em memória, não da pausa.
function stripVolatile(body) {
  const copy = { ...body };
  delete copy.uses_left;
  return copy;
}

describe('(d) GREATEST: a pausa nunca encurta', () => {
  const { pausarAvisos, pausarAvisosPorCrise } = require('../lib/reminder-pause');

  // Avaliador mínimo da única consulta de pausa, com o relógio fixo, para
  // conferir a regra GREATEST(coalesce(atual, now()), now() + horas).
  function bancoComRelogio(agora, atual) {
    const estado = { valor: atual, sql: [] };
    estado.query = async (sql, params) => {
      estado.sql.push(String(sql));
      assert.ok(isPauseSql(sql), 'só a consulta de pausa com GREATEST é aceita');
      const novo = new Date(agora.getTime() + params[1] * 3600 * 1000);
      const base = estado.valor == null ? agora : estado.valor;
      estado.valor = base > novo ? base : novo;
      return { rows: [], rowCount: 1 };
    };
    return estado;
  }

  const agora = new Date('2026-12-22T09:00:00Z');

  test('pausa maior já gravada (ex.: 3 dias) fica como está depois da crise', async () => {
    const tresDias = new Date('2026-12-25T09:00:00Z');
    const b = bancoComRelogio(agora, tresDias);
    assert.equal(await pausarAvisosPorCrise(b, 5), true);
    assert.equal(b.valor.toISOString(), tresDias.toISOString());
  });

  test('pausa menor (acaba em 2 h) é estendida para 24 h', async () => {
    const b = bancoComRelogio(agora, new Date('2026-12-22T11:00:00Z'));
    await pausarAvisosPorCrise(b, 5);
    assert.equal(b.valor.toISOString(), '2026-12-23T09:00:00.000Z');
  });

  test('sem pausa (NULL) ou pausa vencida: 24 h a partir de agora', async () => {
    const vazio = bancoComRelogio(agora, null);
    await pausarAvisos(vazio, 5);
    assert.equal(vazio.valor.toISOString(), '2026-12-23T09:00:00.000Z');
    const vencida = bancoComRelogio(agora, new Date('2026-12-20T09:00:00Z'));
    await pausarAvisos(vencida, 5);
    assert.equal(vencida.valor.toISOString(), '2026-12-23T09:00:00.000Z');
  });

  test('a consulta não leva motivo, texto nem nível de crise', async () => {
    const b = bancoComRelogio(agora, null);
    await pausarAvisosPorCrise(b, 5);
    assert.doesNotMatch(b.sql[0], /motivo|reason|crisis|crise|level|note/i);
  });
});
