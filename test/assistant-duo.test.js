// Grande Irmão do Duo (decisões de 07/12; migração 023 NÃO aplicada).
// Banco simulado que só aplica um filtro se ele estiver no SQL (tirar uma
// condição faz o teste cair) e IA interceptada: nada sai desta máquina.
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
const { isPauseSql } = require('./helpers/reminder-pause-db');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';
process.env.MATCHING_ENABLED = 'false';

const assistantRouter = require('../routes/assistant');
const duoRouter = require('../routes/assistant-duo');
const missionsRouter = require('../routes/missions');
const messagesRouter = require('../routes/messages');
const { stopReminderScheduler } = require('../routes/notifications');
const { clearEndedMissionContext, sweepMissionContexts } = require('../lib/mission-context-cleanup');
const { ACCOUNT_DELETION_STEPS } = require('../lib/account-deletion');
const { DUO_ASSISTANT_CONSENT_VERSION } = require('../lib/duo-assistant');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use('/api/assistant/duo', duoRouter);
app.use('/api/assistant', assistantRouter);
app.use('/api/missions', missionsRouter);
app.use('/api/messages', messagesRouter);

const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
const PAIR = '2026-12-01 10:00:00.123456';
const OLD_PAIR = '2026-11-20 09:00:00';
const db = {};

function resetDb() {
  db.migrated023 = true;
  db.missions = [
    // Duo por convite: a mesma missão, dono 1 e parceira 2.
    { id: 500, user_id: 1, partner_id: 2, mode: 'parceiro', status: 'active', pair_started_at: PAIR,
      title: 'Estudar inglês todos os dias', category: 'aprendizagem', level: 'iniciante',
      daily_minimum: '20 minutos de leitura', commitment_window: 'noite', why_it_matters: 'viajar em junho',
      fallback_plan: 'ler 5 minutos', context: 'Estou no nível básico.', ends_at: null },
    // Rival por convite.
    { id: 600, user_id: 4, partner_id: 5, mode: 'rival', status: 'active', pair_started_at: PAIR, title: 'Correr de manhã cedo', category: 'fitness' },
    // Solo.
    { id: 700, user_id: 6, partner_id: null, mode: 'solo', status: 'active', pair_started_at: null,
      title: 'Caminhar todos os dias de manhã', category: 'habito', daily_minimum: '10 minutos', context: 'Perto de casa.' },
    // Duo terminado.
    { id: 800, user_id: 7, partner_id: 8, mode: 'parceiro', status: 'completed', pair_started_at: PAIR, title: 'Ler um livro inteiro' },
    // Duo pelo pareamento antigo (par por mission_matches): fora.
    { id: 900, user_id: 9, partner_id: 10, mode: 'parceiro', status: 'active', pair_started_at: PAIR, title: 'Par por matches' },
    { id: 901, user_id: 10, partner_id: 9, mode: 'parceiro', status: 'active', pair_started_at: PAIR, title: 'Par por matches' },
    // Outro Duo ativo (11 e 12), para a limpeza periódica não tocar.
    { id: 1000, user_id: 11, partner_id: 12, mode: 'parceiro', status: 'active', pair_started_at: PAIR, title: 'Outro duo ativo' }
  ];
  db.matches = [{ id: 1, mission_a_id: 900, mission_b_id: 901, status: 'active', mode: 'parceiro' }];
  db.consents = [];
  db.notes = [];
  db.nextNote = 1;
  db.queries = [];
  db.blocks = [];
  db.beforeInsert = null;
  db.failNoteInsert = false;
}

const mission = (id) => db.missions.find((m) => m.id === Number(id));
const matched = (m) => db.matches.some((mm) => mm.status === 'active' && (mm.mission_a_id === m.id || mm.mission_b_id === m.id));
const missing = () => Object.assign(new Error('relation "duo_assistant_notes" does not exist'), { code: '42P01' });
const FINAL = ['completed', 'abandoned'];

function addNote(missionId, authorId, question, { pair = PAIR, answer = 'Resposta antiga.' } = {}) {
  const row = { id: db.nextNote++, mission_id: missionId, pair_started_at: pair, author_id: authorId, question, answer, created_at: new Date() };
  db.notes.push(row);
  return row;
}
function addConsent(missionId, userId, pair = PAIR) {
  db.consents.push({ mission_id: missionId, user_id: userId, pair_started_at: pair, version: DUO_ASSISTANT_CONSENT_VERSION, consented_at: new Date() });
}

// Uma condição de «Duo ativo» só vale se estiver no SQL.
function duoActiveBySql(text, m) {
  if (!m) return false;
  if (/m\.status = 'active'/.test(text) && m.status !== 'active') return false;
  if (/m\.mode = 'parceiro'/.test(text) && m.mode !== 'parceiro') return false;
  if (/m\.partner_id IS NOT NULL/.test(text) && m.partner_id == null) return false;
  if (/m\.pair_started_at IS NOT NULL/.test(text) && m.pair_started_at == null) return false;
  if (/NOT EXISTS \( SELECT 1 FROM mission_matches mm/.test(text) && matched(m)) return false;
  if (/\(m\.ends_at IS NULL OR m\.ends_at > NOW\(\)\)/.test(text) && pastEnd(m)) return false;
  return true;
}
const participant = (text, m, uid) => !/\(m\.user_id = \$2(::int)? OR m\.partner_id = \$2(::int)?\)/.test(text) || m.user_id === uid || m.partner_id === uid;
const pastEnd = (m) => m.ends_at != null && new Date(m.ends_at).getTime() <= Date.now();

async function query(sql, params = []) {
  const text = norm(sql);
  db.queries.push({ text, params });
  await new Promise((r) => setTimeout(r, 1));
  if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text)) return { rows: [] };
  if (!db.migrated023 && /duo_assistant_/.test(text)) throw missing();

  // ---- rotas do Duo ----
  if (/^SELECT m\.\*, EXISTS \( SELECT 1 FROM mission_matches mm/.test(text)) {
    const m = mission(params[0]);
    const uid = Number(params[1]);
    if (!m || (m.user_id !== uid && m.partner_id !== uid)) return { rows: [] };
    return { rows: [{ ...m, matched: matched(m), ...(/ AS past_end /.test(text) ? { past_end: pastEnd(m) } : {}) }] };
  }
  if (/^SELECT c\.version, c\.consented_at FROM duo_assistant_consents c JOIN missions m/.test(text)) {
    const m = mission(params[0]);
    const samePair = /c\.pair_started_at = m\.pair_started_at/.test(text);
    const c = db.consents.find((x) => x.mission_id === Number(params[0]) && x.user_id === Number(params[1])
      && (!samePair || (m && x.pair_started_at === m.pair_started_at)));
    return { rows: c ? [{ version: c.version, consented_at: c.consented_at }] : [] };
  }
  if (/^INSERT INTO duo_assistant_consents/.test(text)) {
    if (db.beforeInsert) db.beforeInsert();
    const m = mission(params[0]);
    const uid = Number(params[1]);
    if (!m || !participant(text, m, uid) || !duoActiveBySql(text, m)) return { rows: [] };
    const old = db.consents.find((x) => x.mission_id === m.id && x.user_id === uid);
    const row = { mission_id: m.id, user_id: uid, pair_started_at: m.pair_started_at, version: params[2], consented_at: new Date() };
    if (old) Object.assign(old, row); else db.consents.push(row);
    return { rows: [{ version: row.version, consented_at: row.consented_at }], rowCount: 1 };
  }
  if (/^DELETE FROM duo_assistant_notes WHERE mission_id = \$1 AND author_id = \$2$/.test(text)) {
    const before = db.notes.length;
    db.notes = db.notes.filter((n) => !(n.mission_id === Number(params[0]) && n.author_id === Number(params[1])));
    return { rows: [], rowCount: before - db.notes.length };
  }
  if (/^DELETE FROM duo_assistant_consents WHERE mission_id = \$1 AND user_id = \$2$/.test(text)) {
    const before = db.consents.length;
    db.consents = db.consents.filter((c) => !(c.mission_id === Number(params[0]) && c.user_id === Number(params[1])));
    return { rows: [], rowCount: before - db.consents.length };
  }
  if (/^INSERT INTO duo_assistant_notes/.test(text)) {
    if (db.failNoteInsert) throw Object.assign(new Error('new row violates check constraint, TEXTO'), { code: '23514' });
    const m = mission(params[0]);
    const uid = Number(params[1]);
    if (!m || !participant(text, m, uid) || !duoActiveBySql(text, m)) return { rows: [] };
    if (/AND EXISTS \( SELECT 1 FROM duo_assistant_consents c/.test(text)) {
      const samePair = /c\.pair_started_at = m\.pair_started_at/.test(text);
      const ok = db.consents.some((c) => c.mission_id === m.id && c.user_id === uid && (!samePair || c.pair_started_at === m.pair_started_at));
      if (!ok) return { rows: [] };
    }
    const row = addNote(m.id, uid, params[2], { pair: m.pair_started_at, answer: params[3] });
    return { rows: [{ id: String(row.id), created_at: row.created_at }], rowCount: 1 };
  }
  if (/^SELECT n\.id, \(n\.author_id = \$2\) AS mine/.test(text)) {
    const m = mission(params[0]);
    const samePair = /n\.pair_started_at = m\.pair_started_at/.test(text);
    const inPair = /\(n\.author_id = m\.user_id OR n\.author_id = m\.partner_id\)/.test(text);
    const rows = db.notes
      .filter((n) => n.mission_id === Number(params[0]))
      .filter((n) => !samePair || n.pair_started_at === m.pair_started_at)
      .filter((n) => !inPair || n.author_id === m.user_id || n.author_id === m.partner_id)
      .filter((n) => params[2] == null || n.id < Number(params[2]))
      .sort((a, b) => b.id - a.id)
      .slice(0, Number(params[3]))
      .map((n) => ({ id: String(n.id), mine: n.author_id === Number(params[1]), question: n.question, answer: n.answer, created_at: n.created_at }));
    return { rows };
  }

  // ---- limpezas (lib/duo-assistant) ----
  if (/^DELETE FROM duo_assistant_notes WHERE mission_id = \$1::int$/.test(text)) {
    const before = db.notes.length;
    db.notes = db.notes.filter((n) => n.mission_id !== Number(params[0]));
    return { rows: [], rowCount: before - db.notes.length };
  }
  if (/^DELETE FROM duo_assistant_consents WHERE mission_id = \$1::int$/.test(text)) {
    const before = db.consents.length;
    db.consents = db.consents.filter((c) => c.mission_id !== Number(params[0]));
    return { rows: [], rowCount: before - db.consents.length };
  }
  const endedMatch = text.match(/^DELETE FROM (duo_assistant_notes n|duo_assistant_consents c) USING missions m WHERE \w\.mission_id = m\.id AND m\.status IN \('completed', 'abandoned'\) AND \(m\.id = \$1::int OR m\.user_id = \$2::int OR m\.partner_id = \$2::int\)$/);
  if (endedMatch) {
    const key = /notes/.test(endedMatch[1]) ? 'notes' : 'consents';
    const before = db[key].length;
    db[key] = db[key].filter((x) => {
      const m = mission(x.mission_id);
      const hit = m && FINAL.includes(m.status) && (m.id === Number(params[0]) || m.user_id === Number(params[1]) || m.partner_id === Number(params[1]));
      return !hit;
    });
    return { rows: [], rowCount: before - db[key].length };
  }
  const sweepMatch = text.match(/^DELETE FROM (duo_assistant_notes n|duo_assistant_consents c) USING missions m WHERE \w\.mission_id = m\.id AND \(m\.status IN/);
  if (sweepMatch) {
    const key = /notes/.test(sweepMatch[1]) ? 'notes' : 'consents';
    const who = key === 'notes' ? 'author_id' : 'user_id';
    const before = db[key].length;
    db[key] = db[key].filter((x) => {
      const m = mission(x.mission_id);
      if (!m) return false;
      // Cada condição só vale se estiver no SQL (o Postgres de verdade é
      // conferido no E2E descrito no PR).
      const has = (re) => re.test(text);
      const gone = (has(/m\.status IN \('completed', 'abandoned'\)/) && FINAL.includes(m.status))
        || (has(/OR \(m\.ends_at IS NOT NULL AND m\.ends_at <= NOW\(\)\)/) && pastEnd(m))
        || (has(/m\.mode IS DISTINCT FROM 'parceiro'/) && m.mode !== 'parceiro')
        || (has(/m\.partner_id IS NULL/) && m.partner_id == null)
        || (has(/m\.pair_started_at IS DISTINCT FROM \w\.pair_started_at/) && m.pair_started_at !== x.pair_started_at)
        || (has(new RegExp(`\\w\\.${who} IS DISTINCT FROM m\\.user_id AND \\w\\.${who} IS DISTINCT FROM m\\.partner_id`)) && x[who] !== m.user_id && x[who] !== m.partner_id);
      return !gone;
    });
    return { rows: [], rowCount: before - db[key].length };
  }

  // ---- sair do Duo (routes/missions.js) e bloquear (routes/messages.js) ----
  if (/^SELECT \* FROM missions WHERE id = \$1 AND status = 'active' AND \(user_id = \$2 OR partner_id = \$2\) (LIMIT 1|FOR UPDATE)$/.test(text)) {
    const m = mission(params[0]);
    const uid = Number(params[1]);
    return { rows: m && m.status === 'active' && (m.user_id === uid || m.partner_id === uid) ? [{ ...m }] : [] };
  }
  if (/^SELECT \* FROM missions m WHERE id = \$1 AND \( m\.user_id = \$2 OR m\.partner_id = \$2 \)$/.test(text)) {
    const m = mission(params[0]);
    const uid = Number(params[1]);
    return { rows: m && (m.user_id === uid || m.partner_id === uid) ? [{ ...m }] : [] };
  }
  if (/^SELECT mm\.\*, ma\.user_id AS user_a/.test(text) || /^SELECT mm\.id, ma\.user_id AS user_a/.test(text)) {
    return { rows: [] };
  }
  if (/^UPDATE missions SET partner_id = NULL, mode = 'solo', user_contact = CASE WHEN mode = 'rival' THEN NULL ELSE user_contact END, partner_contact = NULL WHERE id = \$1$/.test(text)) {
    Object.assign(mission(params[0]), { partner_id: null, mode: 'solo' });
    return { rows: [], rowCount: 1 };
  }
  if (/^UPDATE missions SET user_id = partner_id, partner_id = NULL, mode = 'solo', commitment_window = NULL, description = NULL, user_contact = CASE WHEN mode = 'rival' THEN NULL ELSE partner_contact END, partner_contact = NULL WHERE id = \$1$/.test(text)) {
    const m = mission(params[0]);
    Object.assign(m, { user_id: m.partner_id, partner_id: null, mode: 'solo' });
    return { rows: [], rowCount: 1 };
  }
  if (/^UPDATE missions SET mode = 'solo', partner_id = NULL, match_preference = NULL, pair_started_at = NULL, user_contact = CASE WHEN mode = 'rival' THEN NULL ELSE user_contact END, partner_contact = NULL WHERE id = \$1$/.test(text)) {
    Object.assign(mission(params[0]), { mode: 'solo', partner_id: null, match_preference: null, pair_started_at: null });
    return { rows: [], rowCount: 1 };
  }
  if (/^INSERT INTO user_blocks/.test(text)) {
    db.blocks.push({ blocker_id: Number(params[0]), blocked_id: Number(params[1]) });
    return { rows: [], rowCount: 1 };
  }

  // ---- assistente Solo ----
  if (/^SELECT \* FROM missions WHERE id = \$1 AND mode = 'solo' AND \(user_id = \$2 OR partner_id = \$2\) LIMIT 1$/.test(text)) {
    const m = mission(params[0]);
    const uid = Number(params[1]);
    return { rows: m && m.mode === 'solo' && (m.user_id === uid || m.partner_id === uid) ? [{ ...m }] : [] };
  }
  // Todo o resto (dia da missão, check-ins, memória do Solo, contexto): vazio.
  return { rows: [], rowCount: 0 };
}

const sent = [];
let reply = { text: 'Leia 20 minutos hoje, sem pular.' };
let onAiCall = null;
const consoleCalls = [];
let server;
let baseUrl;
const originalKey = process.env.ANTHROPIC_API_KEY;

async function call(method, url, userId, body) {
  const response = await fetch(`${baseUrl}${url}`, {
    method,
    headers: {
      ...(userId ? { Authorization: `Bearer ${jwt.sign({ userId }, process.env.JWT_SECRET)}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const raw = await response.text();
  return { status: response.status, body: raw ? JSON.parse(raw) : {}, raw };
}
const ask = (userId, question, missionId = 500) => call('POST', `/api/assistant/duo/${missionId}/ask`, userId, { question });
const consent = (userId, missionId = 500, value = true) => call('POST', `/api/assistant/duo/${missionId}/consent`, userId, { consent: value });
const notes = (userId, missionId = 500, before) => call('GET', `/api/assistant/duo/${missionId}/notes${before ? `?before=${before}` : ''}`, userId);
const askSolo = (userId, missionId, question = 'o que faço hoje?') => call('POST', '/api/assistant/mission', userId, { mission_id: missionId, question });
const everywhere = () => JSON.stringify({ notes: db.notes, consents: db.consents, console: consoleCalls.map((c) => c.map(String)) });

describe('Grande Irmão do Duo (servidor)', { concurrency: 1 }, () => {
  before(async () => {
    process.env.ANTHROPIC_API_KEY = 'chave-falsa-de-teste';
    mock.method(Pool.prototype, 'query', withAuthDb((sql, params) => query(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({ query, release() {} }));
    installFakeAI(assistantRouter, {
      getReply: () => { if (onAiCall) onAiCall(); return reply; },
      sent
    });
    for (const name of ['log', 'error', 'warn', 'info', 'debug']) {
      mock.method(console, name, (...args) => { consoleCalls.push(args); });
    }
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    assistantRouter.setAiClientForTests(null);
    stopReminderScheduler();
    mock.restoreAll();
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    resetDb();
    sent.length = 0;
    consoleCalls.length = 0;
    reply = { text: 'Leia 20 minutos hoje, sem pular.' };
    onAiCall = null;
    process.env.ANTHROPIC_API_KEY = 'chave-falsa-de-teste';
    assistantRouter.usage.resetForTests();
  });

  // ---------- Acesso ----------
  test('negado: sem login, 401 em todas as rotas', async () => {
    for (const [method, url, body] of [
      ['GET', '/api/assistant/duo/500'], ['POST', '/api/assistant/duo/500/consent', { consent: true }],
      ['DELETE', '/api/assistant/duo/500/consent'], ['POST', '/api/assistant/duo/500/ask', { question: 'oi' }],
      ['GET', '/api/assistant/duo/500/notes']
    ]) {
      assert.equal((await call(method, url, null, body)).status, 401, `${method} ${url}`);
    }
  });

  test('negado: quem não participa recebe 404 em todas as rotas (nada lido nem gravado)', async () => {
    addNote(500, 1, 'pergunta do dono');
    for (const uid of [3, 6]) {
      assert.equal((await call('GET', '/api/assistant/duo/500', uid)).status, 404);
      assert.equal((await consent(uid)).status, 404);
      assert.equal((await call('DELETE', '/api/assistant/duo/500/consent', uid)).status, 404);
      assert.equal((await ask(uid, 'posso ver?')).status, 404);
      const list = await notes(uid);
      assert.equal(list.status, 404);
      assert.equal(list.raw.includes('pergunta do dono'), false);
    }
    assert.equal(db.consents.length, 0);
    assert.equal(db.notes.length, 1);
    assert.equal(sent.length, 0);
    for (const bad of ['abc', '0', '-1', '99999999999']) {
      assert.equal((await notes(1, bad)).status, 404, bad);
    }
  });

  test('negado: Rival continua sem Grande Irmão; Solo, Duo terminado e par por matches: 409', async () => {
    addConsent(600, 4);
    const rival = await ask(4, 'como treino amanhã?', 600);
    assert.equal(rival.status, 409);
    assert.deepEqual(rival.body, { error: 'O Grande Irmão ainda não acompanha o Rival.', code: 'rival_not_supported' });
    assert.equal((await consent(5, 600)).status, 409);
    for (const [uid, mid] of [[6, 700], [7, 800], [9, 900]]) {
      const res = await ask(uid, 'e agora?', mid);
      assert.equal(res.status, 409, `missão ${mid}`);
      assert.equal(res.body.code, 'duo_inactive');
      assert.equal(res.body.error, 'O Grande Irmão da dupla só funciona enquanto o Duo estiver ativo.');
      assert.equal((await notes(uid, mid)).status, 409);
      assert.equal((await consent(uid, mid)).status, 409);
    }
    assert.equal(sent.length, 0);
    assert.equal(db.notes.length, 0);
    // O Solo também não atende Duo nem Rival (mode = 'solo' no SQL).
    assert.equal((await askSolo(1, 500)).status, 404);
    assert.equal((await askSolo(4, 600)).status, 404);
  });

  // ---------- Aceite ----------
  test('aceite: só true vale; grava hora do servidor, versão e o par; o GET mostra', async () => {
    for (const value of ['true', 1, 'sim', null]) {
      const res = await consent(2, 500, value);
      assert.equal(res.status, 400, String(value));
      assert.equal(res.body.code, 'consent_invalid');
    }
    assert.equal((await call('POST', '/api/assistant/duo/500/consent', 2, {})).status, 400);
    assert.equal(db.consents.length, 0);
    const before = await call('GET', '/api/assistant/duo/500', 2);
    assert.equal(before.status, 200);
    assert.deepEqual(before.body.consent, { choice: null, decided_at: null, version: null });
    assert.equal(before.body.uses_left, 4);
    assert.equal(before.body.daily_limit, 4);

    const res = await consent(2);
    assert.equal(res.status, 200);
    assert.equal(res.body.consent.choice, 'yes');
    assert.equal(res.body.consent.version, DUO_ASSISTANT_CONSENT_VERSION);
    assert.ok(Date.parse(res.body.consent.decided_at));
    assert.deepEqual(db.consents.map((c) => [c.mission_id, c.user_id, c.pair_started_at]), [[500, 2, PAIR]]);
    const insert = db.queries.find((q) => /^INSERT INTO duo_assistant_consents/.test(q.text));
    assert.match(insert.text, /NOW\(\)/, 'a hora é a do servidor');
    assert.equal((await call('GET', '/api/assistant/duo/500', 2)).body.consent.choice, 'yes');
    assert.equal((await call('GET', '/api/assistant/duo/500', 1)).body.consent.choice, null, 'o aceite é por pessoa');
  });

  test('negado: sem aceite, a pergunta é recusada com código claro e nada vai à IA', async () => {
    const res = await ask(1, 'como divido os 20 minutos?');
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'duo_consent_required');
    assert.equal(res.body.consent_version, DUO_ASSISTANT_CONSENT_VERSION);
    assert.equal(sent.length, 0);
    assert.equal(db.notes.length, 0);
    assert.equal((await call('GET', '/api/assistant/duo/500', 1)).body.uses_left, 4, 'não gasta resposta');
  });

  test('negado: aceite de um par antigo não vale para o par novo', async () => {
    addConsent(500, 1, OLD_PAIR);
    const res = await ask(1, 'vale o aceite antigo?');
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'duo_consent_required');
    assert.equal(sent.length, 0);
  });

  // ---------- Pergunta ----------
  test('pergunta com aceite: a IA responde, a nota fica para os dois («mine» certo, sem id de ninguém)', async () => {
    addConsent(500, 1);
    const res = await ask(1, '  como divido os 20 minutos?  ');
    assert.equal(res.status, 200);
    assert.equal(res.body.source, 'ai');
    assert.equal(res.body.answer, 'Leia 20 minutos hoje, sem pular.');
    assert.equal(res.body.saved, true);
    assert.equal(res.body.note.mine, true);
    assert.equal(res.body.note.question, 'como divido os 20 minutos?');
    assert.equal(res.body.uses_left, 3);
    assert.equal(sent.length, 1);
    assert.deepEqual(db.notes.map((n) => [n.mission_id, n.author_id, n.pair_started_at, n.question]), [[500, 1, PAIR, 'como divido os 20 minutos?']]);

    const owner = await notes(1);
    const partner = await notes(2);
    assert.equal(owner.status, 200);
    assert.equal(partner.status, 200);
    assert.equal(owner.body.notes[0].mine, true);
    assert.equal(partner.body.notes[0].mine, false);
    assert.equal(partner.body.notes[0].answer, 'Leia 20 minutos hoje, sem pular.');
    assert.equal(partner.raw.includes('author_id'), false);
    assert.equal(partner.raw.includes('"user_id"'), false);
    assert.deepEqual(Object.keys(partner.body.notes[0]).sort(), ['answer', 'created_at', 'id', 'mine', 'question']);
    // Ler as notas não pede aceite (o aceite é para mostrar as próprias perguntas).
    assert.equal(db.consents.some((c) => c.user_id === 2), false);
  });

  test('o que vai à IA: só o contrato e a pergunta atual; nada das notas da dupla, do parceiro nem da memória', async () => {
    addConsent(500, 2);
    addNote(500, 1, 'PERGUNTA-ANTIGA-DO-DONO', { answer: 'RESPOSTA-ANTIGA-DO-DONO' });
    const res = await ask(2, 'qual livro em inglês começo?');
    assert.equal(res.status, 200);
    const body = sent[0].body;
    assert.match(body, /qual livro em inglês começo\?/);
    assert.match(body, /20 minutos de leitura/);
    assert.match(body, /missão em dupla/);
    assert.match(body, /sem memoria ainda/);
    assert.match(body, /notas do check-in: sem notas/);
    for (const leak of ['PERGUNTA-ANTIGA-DO-DONO', 'RESPOSTA-ANTIGA-DO-DONO', 'perdeu o parceiro']) {
      assert.equal(body.includes(leak), false, leak);
    }
    // Nenhuma leitura de memória do Solo nem de check-ins para o Duo.
    assert.equal(db.queries.some((q) => /assistant_contexts|FROM checkins WHERE mission_id = \$1 AND user_id = \$2 ORDER BY day_number DESC/.test(q.text)), false);
    const prompt = duoRouter.buildDuoMissionContext(mission(500), 'oi');
    assert.equal(prompt.includes('Você acompanha esta missão de 30 dias no lugar do amigo que parou'), false);
  });

  // ---------- Crise ----------
  test('crise na pergunta: privada; nada à IA, às notas, ao parceiro ou ao log; não gasta resposta', async () => {
    addConsent(500, 1);
    const res = await ask(1, 'hoje eu quero me matar');
    assert.equal(res.status, 200);
    assert.equal(res.body.crisis, true);
    assert.equal(res.body.crisis_level, 'alto');
    assert.equal(res.body.source, 'crisis');
    assert.equal(res.body.saved, false);
    assert.equal(res.body.uses_left, 4);
    assert.equal(sent.length, 0);
    assert.equal(db.notes.length, 0);
    assert.equal(everywhere().includes('matar'), false);
    assert.equal(db.queries.some((q) => JSON.stringify(q.params).includes('matar')), false, 'nem chega ao banco');
    const partner = await notes(2);
    assert.deepEqual(partner.body.notes, [], 'o parceiro não recebe nada, nem «pergunta removida»');
  });

  test('crise vem antes do aceite, do 404 e do tamanho: quem pergunta vê a ajuda, nada é gravado', async () => {
    const noConsent = await ask(1, 'hoje eu quero me matar');
    assert.equal(noConsent.body.crisis, true);
    const outsider = await ask(3, 'hoje eu quero me matar');
    assert.equal(outsider.status, 200);
    assert.equal(outsider.body.crisis, true);
    const long = await ask(1, 'hoje eu quero me matar ' + 'a'.repeat(600));
    assert.equal(long.body.crisis, true);
    assert.equal(sent.length, 0);
    assert.equal(db.notes.length + db.consents.length, 0);
  });

  test('transtorno alimentar na pergunta: crisis_kind e nada gravado', async () => {
    addConsent(500, 1);
    const res = await ask(1, 'ha tres dias que nao como');
    assert.equal(res.body.crisis, true);
    assert.equal(res.body.crisis_kind, 'alimentar');
    assert.equal(sent.length, 0);
    assert.equal(db.notes.length, 0);
  });

  test('crise na resposta da IA: nada gravado, a vaga volta', async () => {
    addConsent(500, 1);
    reply = { text: 'eu quero me matar' };
    const res = await ask(1, 'pergunta neutra sobre leitura');
    assert.equal(res.body.crisis, true);
    assert.equal(res.body.saved, false);
    assert.equal(res.body.uses_left, 4);
    assert.equal(db.notes.length, 0);
    assert.equal(everywhere().includes('matar'), false);
    // Isaac, 22/12: frase de «resposta não mostrada» e pausa só de quem perguntou.
    const { ASSISTANT_ANSWER_CRISIS_MESSAGE } = require('../routes/assistant');
    assert.equal(res.body.answer, ASSISTANT_ANSWER_CRISIS_MESSAGE);
    assert.deepEqual(db.queries.filter((q) => isPauseSql(q.text)).map((q) => q.params), [[1, 24]]);
  });

  test('crise na pergunta: a frase de antes («Sua pergunta não foi enviada»)', async () => {
    addConsent(500, 1);
    const res = await ask(1, 'eu quero me matar');
    const { ASSISTANT_CRISIS_MESSAGE } = require('../routes/assistant');
    assert.equal(res.body.answer, ASSISTANT_CRISIS_MESSAGE);
  });

  test('crise no contrato (vai ao prompt): nada à IA', async () => {
    addConsent(500, 2);
    mission(500).fallback_plan = 'hoje eu quero me matar';
    const res = await ask(2, 'pergunta neutra');
    assert.equal(res.body.crisis, true);
    assert.equal(sent.length, 0);
    assert.equal(db.notes.length, 0);
    // Negado: texto do contrato (pode ser do parceiro) não pausa quem perguntou.
    assert.equal(db.queries.some((q) => isPauseSql(q.text)), false);
  });

  // ---------- Textos inválidos ----------
  test('negado: pergunta vazia, não-texto, longa e enorme: 400 sem banco', async () => {
    for (const q of ['', '   ', 12, null, ['a']]) {
      const res = await ask(1, q);
      assert.equal(res.status, 400, JSON.stringify(q));
      assert.equal(res.body.code, 'question_invalid');
    }
    assert.equal((await ask(1, 'a'.repeat(501))).body.code, 'question_too_long');
    assert.equal((await ask(1, 'a'.repeat(5000))).body.code, 'question_too_long');
    assert.equal(db.queries.length, 0);
  });

  // ---------- Limite somado ----------
  test('limite: 4 por pessoa por dia SOMANDO Solo e Duo; a reserva não vai às notas', async () => {
    // A pessoa 2 também tem uma missão Solo.
    db.missions.push({ id: 510, user_id: 2, partner_id: null, mode: 'solo', status: 'active', title: 'Caminhar todos os dias de manhã', category: 'habito', daily_minimum: '10 minutos', context: 'Perto de casa.' });
    addConsent(500, 2);
    assert.equal((await askSolo(2, 510)).body.source, 'ai');
    assert.equal((await askSolo(2, 510)).body.source, 'ai');
    assert.equal((await ask(2, 'pergunta 3')).body.uses_left, 1);
    assert.equal((await ask(2, 'pergunta 4')).body.uses_left, 0);
    const fifth = await ask(2, 'pergunta 5');
    assert.equal(fifth.status, 200);
    assert.equal(fifth.body.source, 'fallback');
    assert.equal(fifth.body.fallback_reason, 'daily_limit');
    assert.equal(fifth.body.saved, false);
    assert.equal(fifth.body.uses_left, 0);
    assert.equal(sent.length, 4);
    assert.deepEqual(db.notes.map((n) => n.question), ['pergunta 3', 'pergunta 4']);
    // E o Solo também vê o limite gasto no Duo.
    assert.equal((await askSolo(2, 510)).body.fallback_reason, 'daily_limit');
    // Cada um vê só o seu contador.
    assert.equal((await call('GET', '/api/assistant/duo/500', 1)).body.uses_left, 4);
  });

  test('sem chave e erro da IA: resposta reserva, nada gravado, não gasta', async () => {
    addConsent(500, 1);
    delete process.env.ANTHROPIC_API_KEY;
    const noKey = await ask(1, 'pergunta sem chave');
    assert.equal(noKey.body.source, 'fallback');
    assert.equal(noKey.body.fallback_reason, 'missing_api_key');
    assert.equal(noKey.body.saved, false);
    process.env.ANTHROPIC_API_KEY = 'chave-falsa-de-teste';
    reply = { status: 529 };
    const down = await ask(1, 'pergunta com a IA fora');
    assert.equal(down.body.fallback_reason, 'ai_unavailable');
    assert.equal(down.body.uses_left, 4);
    assert.equal(db.notes.length, 0);
    assert.equal(everywhere().includes('TEXTO-DO-PROVEDOR'), false);
    assert.equal(everywhere().includes('pergunta com a IA fora'), false);
  });

  test('negado: o parceiro sai durante a chamada à IA: a resposta não vai às notas', async () => {
    addConsent(500, 1);
    onAiCall = () => Object.assign(mission(500), { partner_id: null, mode: 'solo' });
    const res = await ask(1, 'pergunta durante a saída');
    assert.equal(res.status, 200);
    assert.equal(res.body.source, 'ai');
    assert.equal(res.body.saved, false);
    assert.equal(res.body.code, 'duo_inactive');
    assert.equal(db.notes.length, 0);
  });

  test('negado: o aceite é retirado durante a chamada: nada gravado', async () => {
    addConsent(500, 1);
    onAiCall = () => { db.consents = []; };
    const res = await ask(1, 'pergunta enquanto retira');
    assert.equal(res.body.saved, false);
    assert.equal(db.notes.length, 0);
  });

  test('negado: missão com prazo vencido (ends_at no passado, status ainda active) conta como terminada', async () => {
    addConsent(500, 1);
    addNote(500, 2, 'nota antiga');
    mission(500).ends_at = new Date(Date.now() - 60 * 1000);
    for (const res of [await ask(1, 'ainda vale?'), await consent(2), await notes(1), await call('GET', '/api/assistant/duo/500', 2)]) {
      assert.equal(res.status, 409);
      assert.equal(res.body.code, 'duo_inactive');
    }
    assert.equal(sent.length, 0);
    // A rotina apaga a partir do ends_at, sem esperar 30 dias.
    addNote(1000, 11, 'duo sem prazo vencido');
    await sweepMissionContexts({ query });
    assert.deepEqual(db.notes.map((n) => n.question), ['duo sem prazo vencido']);
    assert.equal(db.consents.length, 0);
  });

  test('negado: o prazo vence durante a chamada à IA: nada gravado (duo_inactive)', async () => {
    addConsent(500, 1);
    onAiCall = () => { mission(500).ends_at = new Date(Date.now() - 1000); };
    const res = await ask(1, 'pergunta no último minuto');
    assert.equal(res.body.saved, false);
    assert.equal(res.body.code, 'duo_inactive');
    assert.equal(db.notes.length, 0);
  });

  test('falha ao gravar a nota: código próprio e a mensagem genérica, não «duo_inactive»; sem texto no log', async () => {
    addConsent(500, 1);
    db.failNoteInsert = true;
    const res = await ask(1, 'pergunta com falha ao gravar');
    assert.equal(res.status, 200);
    assert.equal(res.body.source, 'ai');
    assert.equal(res.body.saved, false);
    assert.equal(res.body.code, 'duo_note_save_failed');
    assert.equal(res.body.message, 'Não foi possível gerar uma resposta agora. Tente de novo daqui a pouco.');
    assert.equal(everywhere().includes('pergunta com falha'), false);
    assert.equal(everywhere().includes('TEXTO'), false);
  });

  test('negado: o par vira par por matches entre a leitura e o aceite: nada gravado', async () => {
    db.beforeInsert = () => db.matches.push({ id: 2, mission_a_id: 500, mission_b_id: 1000, status: 'active' });
    const res = await consent(2);
    assert.equal(res.status, 409);
    assert.equal(db.consents.length, 0);
  });

  // ---------- Lista ----------
  test('lista: 20 mais novas e «Ver mais antigas» pelo cursor; cursor inválido é 400', async () => {
    for (let i = 1; i <= 21; i += 1) addNote(500, i % 2 ? 1 : 2, `pergunta ${i}`);
    const first = await notes(2);
    assert.equal(first.body.notes.length, 20);
    assert.equal(first.body.notes[0].question, 'pergunta 21');
    assert.equal(first.body.notes[19].question, 'pergunta 2');
    assert.equal(first.body.next_before, first.body.notes[19].id);
    const second = await notes(2, 500, first.body.next_before);
    assert.deepEqual(second.body.notes.map((n) => n.question), ['pergunta 1']);
    assert.equal(second.body.next_before, null);
    for (const bad of ['abc', '0', '-3', '1.5', '9'.repeat(30)]) {
      assert.equal((await notes(2, 500, bad)).status, 400, bad);
    }
    const empty = await notes(1, 1000 /* não participa */);
    assert.equal(empty.status, 404);
  });

  test('negado: notas de um par antigo ou de quem saiu do par não aparecem', async () => {
    addNote(500, 1, 'DO-PAR-ANTIGO', { pair: OLD_PAIR });
    addNote(500, 3, 'DE-QUEM-SAIU');
    addNote(500, 2, 'do par atual');
    const res = await notes(1);
    assert.deepEqual(res.body.notes.map((n) => n.question), ['do par atual']);
  });

  // ---------- Apagar ----------
  test('retirar o aceite: apaga o aceite e as notas da pessoa; as do outro ficam', async () => {
    addConsent(500, 1);
    addConsent(500, 2);
    addNote(500, 1, 'do dono');
    addNote(500, 2, 'da parceira');
    const res = await call('DELETE', '/api/assistant/duo/500/consent', 1);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { consent: { choice: null, decided_at: null, version: null }, notes_deleted: 1 });
    assert.deepEqual(db.notes.map((n) => n.question), ['da parceira']);
    assert.deepEqual(db.consents.map((c) => c.user_id), [2]);
    assert.equal((await ask(1, 'de novo?')).body.code, 'duo_consent_required');
  });

  for (const [name, run] of [
    ['a parceira sai da missão (abandonar)', () => call('POST', '/api/missions/500/abandon', 2)],
    ['o dono sai da missão (abandonar)', () => call('POST', '/api/missions/500/abandon', 1)],
    ['continuar em Solo', () => call('POST', '/api/missions/500/continue-solo', 1)],
    ['bloquear', () => call('POST', '/api/messages/500/block', 2)]
  ]) {
    test(`fim do par (${name}): notas e aceites somem para os dois; quem saiu leva 404`, async () => {
      addConsent(500, 1);
      addConsent(500, 2);
      addNote(500, 1, 'do dono');
      addNote(500, 2, 'da parceira');
      addNote(1000, 11, 'de outro duo');
      addConsent(1000, 11);
      const res = await run();
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(db.notes.map((n) => n.question), ['de outro duo'], 'só o outro Duo fica');
      assert.deepEqual(db.consents.map((c) => c.mission_id), [1000]);
      const stay = mission(500).user_id;
      const left = stay === 1 ? 2 : 1;
      assert.equal((await notes(left)).status, 404, 'quem saiu não é mais participante');
      assert.equal((await ask(left, 'ainda posso?')).status, 404);
      assert.equal((await notes(stay)).status, 409, 'quem fica vê «sem par»');
    });
  }

  test('fim da missão: tudo sai para os dois; missão ativa não é tocada', async () => {
    addNote(500, 1, 'do dono');
    addNote(1000, 11, 'de outro duo');
    addConsent(500, 2);
    await clearEndedMissionContext({ query }, { missionId: 500, userId: 1 });
    assert.equal(db.notes.length, 2, 'negado: missão ainda ativa fica');
    mission(500).status = 'completed';
    await clearEndedMissionContext({ query }, { missionId: 500, userId: 1 });
    assert.deepEqual(db.notes.map((n) => n.question), ['de outro duo']);
    assert.equal(db.consents.length, 0);
  });

  test('limpeza periódica: apaga o que sobrou de par que acabou; o par ativo fica', async () => {
    addNote(1000, 11, 'par ativo');
    addConsent(1000, 12);
    addNote(500, 1, 'par antigo', { pair: OLD_PAIR });
    addNote(800, 7, 'missão concluída');
    addNote(700, 6, 'missão que virou solo');
    addNote(500, 3, 'autor fora do par');
    addConsent(500, 1, OLD_PAIR);
    await sweepMissionContexts({ query });
    assert.deepEqual(db.notes.map((n) => n.question), ['par ativo']);
    assert.deepEqual(db.consents.map((c) => c.mission_id), [1000]);
  });

  test('apagar a conta: notas e aceites do par saem antes da troca de dono', () => {
    const names = ACCOUNT_DELETION_STEPS.map((s) => s.name);
    assert.equal(names[0], 'notas_da_dupla');
    assert.equal(names[1], 'aceites_do_grande_irmao_da_dupla');
    assert.ok(names.indexOf('notas_da_dupla') < names.indexOf('missoes_passadas_ao_parceiro'));
    const [notesStep, consentsStep] = ACCOUNT_DELETION_STEPS;
    assert.equal(notesStep.optional, true);
    assert.equal(consentsStep.optional, true);
    assert.match(norm(notesStep.sql), /^DELETE FROM duo_assistant_notes WHERE author_id = \$1 OR mission_id IN \(SELECT id FROM missions WHERE user_id = \$1 OR partner_id = \$1\)$/);
    assert.match(norm(consentsStep.sql), /^DELETE FROM duo_assistant_consents WHERE user_id = \$1 OR mission_id IN \(SELECT id FROM missions WHERE user_id = \$1 OR partner_id = \$1\)$/);
  });

  // ---------- Antes da 023 ----------
  test('antes da 023: 503 calmo nas rotas do Duo; o Solo segue igual', async () => {
    db.migrated023 = false;
    for (const res of [
      await call('GET', '/api/assistant/duo/500', 1), await consent(1), await call('DELETE', '/api/assistant/duo/500/consent', 1),
      await ask(1, 'oi, tudo certo?'), await notes(1)
    ]) {
      assert.equal(res.status, 503);
      assert.equal(res.body.code, 'duo_assistant_unavailable');
    }
    assert.equal(sent.length, 0);
    assert.equal((await askSolo(6, 700)).body.source, 'ai');
    // A saída do Duo também segue (limpeza é no-op calmo, sem log).
    consoleCalls.length = 0;
    assert.equal((await call('POST', '/api/missions/500/abandon', 2)).status, 200);
    assert.equal(consoleCalls.length, 0);
  });

  // ---------- Migração ----------
  test('023: só acrescenta, NÃO aplicada, explica a volta', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '023_duo_assistant_notes.sql'), 'utf8');
    const body = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    assert.doesNotMatch(body, /\bDROP\b|\bDELETE FROM\b|\bUPDATE\s+\w+\s+SET\b|\bTRUNCATE\b/i);
    assert.match(sql, /NÃO APLICAR sem o sim do dono do projeto/);
    assert.match(sql, /DROP TABLE IF EXISTS duo_assistant_notes;/);
    assert.match(body, /CREATE TABLE IF NOT EXISTS duo_assistant_consents/);
    assert.match(body, /CREATE TABLE IF NOT EXISTS duo_assistant_notes/);
    assert.match(body, /REFERENCES users\(id\) ON DELETE CASCADE/);
    assert.match(body, /VALUES \('023_duo_assistant_notes'\)/);
  });
});
