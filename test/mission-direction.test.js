// Missão de parar + troca única (Parte 5, 18/12; migração 026 só escrita).
// Criação com direção e «quando der vontade», e a rota de troca única com os
// casos negados. Banco simulado; nenhum banco real, nenhum push real.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const missionsRouter = require('../routes/missions');
const { hideCommitmentWindow, publicMission, MISSION_COLUMNS_PUBLIC } = require('../lib/mission-public');

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

const state = { queries: [], missoes: new Map(), proximoId: 100, semColuna: false, consentimento: true, avisos: [], pushes: 0 };

function handle(sql, params = []) {
  const text = normalize(sql);
  state.queries.push({ text, params });
  if (/^INSERT INTO missions/i.test(text)) {
    if (state.semColuna && /\b(direction|urge_plan)\b/.test(text)) {
      throw Object.assign(new Error('column "direction" of relation "missions" does not exist'), { code: '42703' });
    }
    const id = state.proximoId++;
    const missao = { id, user_id: params[0], title: params[1], status: 'waiting', daily_minimum: params[6] };
    state.missoes.set(id, missao);
    return { rows: [missao] };
  }
  if (/^UPDATE missions SET status = 'active'/i.test(text)) {
    const m = state.missoes.get(params[2]) || { id: params[2], user_id: 1 };
    Object.assign(m, { status: 'active', started_at: params[0], ends_at: params[1], duration_days: params[3] });
    return { rows: [m] };
  }
  // Troca única: leitura travada da missão (só do dono, pelo SQL).
  if (/^SELECT m\.id, m\.user_id, m\.partner_id, m\.mode/i.test(text)) {
    const m = state.missoes.get(Number(params[0]));
    if (!m) return { rows: [] };
    if (!/m\.user_id = \$2/.test(text) || Number(m.user_id) !== Number(params[1])) return { rows: [] };
    return {
      rows: [{
        id: m.id, user_id: m.user_id, partner_id: m.partner_id ?? null, mode: m.mode || 'solo',
        match_preference: m.match_preference ?? null, status: m.status,
        has_direction_columns: !state.semColuna,
        direction: m.direction ?? null,
        direction_switched_at: m.direction_switched_at ?? null
      }]
    };
  }
  if (/^UPDATE missions SET direction = 'menos'/i.test(text)) {
    const m = state.missoes.get(Number(params[0]));
    if (!m || Number(m.user_id) !== Number(params[1])) return { rows: [] };
    if (/status = 'active'/.test(text) && m.status !== 'active') return { rows: [] };
    if (/direction_switched_at IS NULL/.test(text) && m.direction_switched_at) return { rows: [] };
    m.direction = 'menos';
    m.direction_switched_at = new Date().toISOString();
    if (params[2] !== null) m.daily_minimum = params[2];
    if (params[3] !== null) m.urge_plan = params[3];
    return { rows: [{ ...m }] };
  }
  if (/^INSERT INTO notification_log/i.test(text)) {
    state.avisos.push({ user_id: params[0], mission_id: params[1], kind: params[2] });
    return { rows: [{ id: state.avisos.length }] };
  }
  if (/FROM push_subscriptions/i.test(text)) {
    state.pushes += 1;
    return { rows: state.comInscricao ? [{ endpoint: 'https://push.example.test/2', p256dh: 'k', auth: 'a' }] : [] };
  }
  if (/health_consent_at/.test(text)) {
    return { rows: [{ has_column: !state.semColuna, decided_at: state.consentimento ? '2026-12-18T09:00:00Z' : null, version: 'saude-parar-1' }] };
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

const CONTRATO = { title: 'Parar de fumar', category: 'saude' };
const inserts = () => state.queries.filter((q) => /^INSERT INTO missions/i.test(q.text));
const trocas = () => state.queries.filter((q) => /^UPDATE missions SET direction/i.test(q.text));

function missao(extra = {}) {
  const m = { id: 7, user_id: 1, partner_id: null, mode: 'solo', status: 'active', started_at: '2026-12-10T08:00:00Z',
    daily_minimum: '30 minutos sem celular', direction: null, direction_switched_at: null, ...extra };
  state.missoes.set(m.id, m);
  return m;
}

describe('missão de parar: criação', { concurrency: 1 }, () => {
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
    state.semColuna = false;
    state.consentimento = true;
    state.avisos = [];
    state.pushes = 0;
  });

  test('cria de parar com limite zero e «quando der vontade» aparado', async () => {
    const r = await chamar('POST', '/api/missions', 1, {
      ...CONTRATO, direction: 'menos', daily_minimum: 0, urge_plan: '  bebo um copo d\'água   e saio 5 minutos  '
    });
    assert.equal(r.status, 201);
    const ins = inserts()[0];
    assert.match(ins.text, /, direction, urge_plan \)/);
    assert.equal(ins.params[6], '0', 'limite zero não some');
    assert.ok(ins.params.includes('menos'));
    assert.ok(ins.params.includes('bebo um copo d\'água e saio 5 minutos'));
  });

  test('cria de começar («mais») sem «quando der vontade»', async () => {
    const r = await chamar('POST', '/api/missions', 1, { ...CONTRATO, title: 'Ler', direction: 'mais' });
    assert.equal(r.status, 201);
    assert.match(inserts()[0].text, /, direction \)/);
    assert.doesNotMatch(inserts()[0].text, /urge_plan/);
  });

  test('sem direção: INSERT igual ao de antes (funciona sem a 026)', async () => {
    const r = await chamar('POST', '/api/missions', 1, { ...CONTRATO, daily_minimum: 'Uma página' });
    assert.equal(r.status, 201);
    assert.doesNotMatch(inserts()[0].text, /direction|urge_plan/);
    assert.equal(inserts()[0].params[6], 'Uma página');
  });

  test('nega missão de parar no Rival (409 calmo, nada gravado); Duo e Solo seguem', async () => {
    const r = await chamar('POST', '/api/missions', 1, { ...CONTRATO, direction: 'menos', mode: 'rival' });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'rival_no_stop');
    assert.equal(r.body.error, 'Missão de parar não entra no Rival.');
    assert.equal(inserts().length, 0);
    for (const mode of ['parceiro', 'solo', undefined]) {
      assert.equal((await chamar('POST', '/api/missions', 1, { ...CONTRATO, direction: 'menos', mode })).status, 201, String(mode));
    }
    assert.equal((await chamar('POST', '/api/missions', 1, { ...CONTRATO, direction: 'mais', mode: 'rival' })).status, 201);
  });

  test('nega direção inválida (nada gravado)', async () => {
    for (const direction of ['parar', 'MENOS', 1, true, ['menos'], { v: 'menos' }]) {
      const r = await chamar('POST', '/api/missions', 1, { ...CONTRATO, direction });
      assert.equal(r.status, 400, JSON.stringify(direction));
      assert.equal(r.body.code, 'invalid_direction');
    }
    assert.equal(inserts().length, 0);
  });

  test('nega «quando der vontade» fora da missão de parar', async () => {
    for (const direction of [undefined, 'mais']) {
      const r = await chamar('POST', '/api/missions', 1, { ...CONTRATO, direction, urge_plan: 'respiro fundo' });
      assert.equal(r.status, 400);
      assert.equal(r.body.code, 'urge_plan_needs_stop');
    }
    assert.equal(inserts().length, 0);
  });

  test('nega «quando der vontade» longo ou que não é texto', async () => {
    const longo = await chamar('POST', '/api/missions', 1, { ...CONTRATO, direction: 'menos', urge_plan: 'x'.repeat(201) });
    assert.equal(longo.status, 400);
    assert.equal(longo.body.code, 'urge_plan_too_long');
    const certo = await chamar('POST', '/api/missions', 1, { ...CONTRATO, direction: 'menos', urge_plan: 'x'.repeat(200) });
    assert.equal(certo.status, 201);
    const numero = await chamar('POST', '/api/missions', 1, { ...CONTRATO, direction: 'menos', urge_plan: 5 });
    assert.equal(numero.status, 400);
    assert.equal(numero.body.code, 'invalid_urge_plan');
    assert.equal(inserts().length, 1);
  });

  test('crise no «quando der vontade»: ajuda e nada gravado', async () => {
    const r = await chamar('POST', '/api/missions', 1, { ...CONTRATO, direction: 'menos', urge_plan: 'quero me matar' });
    assert.equal(r.status, 200);
    assert.equal(r.body.crisis, true);
    assert.equal(inserts().length, 0);
  });

  test('sem o consentimento de saúde: «quando der vontade» dá 403 e nada é criado', async () => {
    state.consentimento = false;
    const r = await chamar('POST', '/api/missions', 1, { ...CONTRATO, direction: 'menos', daily_minimum: '0', urge_plan: 'saio para caminhar' });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'health_consent_required');
    assert.equal(r.body.error, 'O «quando der vontade» só é guardado com a sua autorização. Sem ela, a missão de parar funciona sem esse texto.');
    assert.equal(inserts().length, 0);
  });

  test('sem o consentimento, a missão de parar com limite nasce normal', async () => {
    state.consentimento = false;
    const r = await chamar('POST', '/api/missions', 1, { ...CONTRATO, direction: 'menos', daily_minimum: '0' });
    assert.equal(r.status, 201);
    assert.match(inserts()[0].text, /, direction \)/);
    assert.equal(state.queries.filter((q) => /health_consent_at/.test(q.text)).length, 0, 'sem urge_plan nem lê o consentimento');
  });

  test('o consentimento é lido depois de travar a linha da pessoa', async () => {
    await chamar('POST', '/api/missions', 1, { ...CONTRATO, direction: 'menos', urge_plan: 'respiro fundo' });
    const t = state.queries.map((q) => q.text);
    const trava = t.findIndex((x) => /^SELECT id FROM users WHERE id = \$1 FOR UPDATE/.test(x));
    const leitura = t.findIndex((x) => /health_consent_at/.test(x));
    const grava = t.findIndex((x) => /^INSERT INTO missions/.test(x));
    assert.ok(trava >= 0 && trava < leitura && leitura < grava, `${trava} ${leitura} ${grava}`);
  });

  test('antes da 026: direção dá 503 calmo (o site reenvia sem); sem direção segue', async () => {
    state.semColuna = true;
    const r = await chamar('POST', '/api/missions', 1, { ...CONTRATO, direction: 'menos', area: 'corpo' });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'direction_unavailable');
    const semDirecao = await chamar('POST', '/api/missions', 1, { ...CONTRATO });
    assert.equal(semDirecao.status, 201);
  });
});

describe('missão de parar: troca única', { concurrency: 1 }, () => {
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
    state.semColuna = false;
    state.consentimento = true;
    state.avisos = [];
    state.pushes = 0;
  });

  test('dono troca uma vez: vira de parar, os dias continuam', async () => {
    const m = missao();
    const r = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos', daily_minimum: 0, urge_plan: 'saio para caminhar' });
    assert.equal(r.status, 200);
    assert.equal(r.body.saved, true);
    assert.equal(r.body.mission.direction, 'menos');
    assert.ok(r.body.mission.direction_switched_at);
    assert.equal(r.body.mission.urge_plan, 'saio para caminhar');
    assert.equal(m.daily_minimum, '0');
    assert.equal(r.body.mission.started_at, '2026-12-10T08:00:00Z');
    // Não zera: nada mexe em started_at, nos check-ins ou no placar.
    for (const q of state.queries) {
      assert.doesNotMatch(q.text, /started_at\s*=|ends_at\s*=|user_score\s*=|(DELETE FROM|UPDATE) checkins/i, q.text);
    }
    assert.equal(state.avisos.length, 0, 'Solo: ninguém é avisado');
    assert.equal(r.body.partner_notified, false);
  });

  test('sem limite novo: o mínimo de antes fica', async () => {
    const m = missao();
    const r = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos' });
    assert.equal(r.status, 200);
    assert.equal(m.daily_minimum, '30 minutos sem celular');
  });

  test('nega a segunda troca', async () => {
    missao();
    assert.equal((await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos' })).status, 200);
    const segunda = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos' });
    assert.equal(segunda.status, 409);
    assert.equal(segunda.body.code, 'already_switched');
    assert.equal(segunda.body.error, 'Esta missão já foi trocada uma vez.');
  });

  test('nega quando a marca já existe mesmo com direção apagada', async () => {
    missao({ direction: 'mais', direction_switched_at: '2026-12-12T10:00:00Z' });
    const r = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos' });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'already_switched');
    assert.equal(trocas().length, 0);
  });

  test('nega missão que já nasceu de parar', async () => {
    missao({ direction: 'menos' });
    const r = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos' });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'already_stop');
    assert.equal(trocas().length, 0);
  });

  test('nega no Rival (em par ou esperando par)', async () => {
    for (const extra of [{ mode: 'rival', partner_id: 2 }, { mode: 'solo', match_preference: 'rival' }]) {
      state.missoes.clear();
      missao(extra);
      const r = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos' });
      assert.equal(r.status, 409, JSON.stringify(extra));
      assert.equal(r.body.code, 'rival_no_switch');
    }
    assert.equal(trocas().length, 0);
    assert.equal(state.avisos.length, 0);
  });

  test('nega quem não é o dono: parceiro do Duo e estranho (404)', async () => {
    missao({ mode: 'parceiro', partner_id: 2 });
    for (const user of [2, 3]) {
      const r = await chamar('POST', '/api/missions/7/direction', user, { direction: 'menos' });
      assert.equal(r.status, 404, `usuário ${user}`);
      assert.equal(r.body.code, 'not_found');
    }
    assert.equal(trocas().length, 0);
    assert.equal(state.missoes.get(7).direction, null);
  });

  test('nega missão que não está ativa', async () => {
    for (const status of ['completed', 'abandoned', 'waiting', 'merged']) {
      state.missoes.clear();
      missao({ status });
      const r = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos' });
      assert.equal(r.status, 409, status);
      assert.equal(r.body.code, 'mission_not_active');
    }
    assert.equal(trocas().length, 0);
  });

  test('nega direção inválida sem ler o banco', async () => {
    missao();
    for (const corpo of [{}, { direction: 'mais' }, { direction: 'MENOS' }, { direction: 1 }, { direction: ['menos'] }]) {
      const r = await chamar('POST', '/api/missions/7/direction', 1, corpo);
      assert.equal(r.status, 400, JSON.stringify(corpo));
      assert.equal(r.body.code, 'invalid_direction');
    }
    assert.equal(state.queries.filter((q) => /FROM missions|UPDATE missions/i.test(q.text)).length, 0);
  });

  test('id inválido: 404', async () => {
    const r = await chamar('POST', '/api/missions/abc/direction', 1, { direction: 'menos' });
    assert.equal(r.status, 404);
  });

  test('crise no limite ou no «quando der vontade»: nada trocado', async () => {
    missao();
    for (const corpo of [{ urge_plan: 'quero me matar' }, { daily_minimum: 'sinto que sou um peso' }]) {
      const r = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos', ...corpo });
      assert.equal(r.status, 200);
      assert.equal(r.body.crisis, true);
      assert.equal(r.body.saved, false);
    }
    assert.equal(trocas().length, 0);
    assert.equal(state.missoes.get(7).direction, null);
  });

  test('texto longo: 400 e nada trocado', async () => {
    missao();
    const r = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos', urge_plan: 'y'.repeat(201) });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'urge_plan_too_long');
    assert.equal(trocas().length, 0);
  });

  test('antes da 026: 503 calmo, nada gravado', async () => {
    state.semColuna = true;
    missao();
    const r = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos' });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'direction_unavailable');
    assert.equal(trocas().length, 0);
  });

  test('sem o consentimento: troca com «quando der vontade» dá 403 e nada muda', async () => {
    state.consentimento = false;
    missao();
    const r = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos', urge_plan: 'saio para caminhar' });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'health_consent_required');
    assert.equal(trocas().length, 0);
    assert.equal(state.missoes.get(7).direction, null);
  });

  test('sem o consentimento: a troca com limite (sem o plano) funciona', async () => {
    state.consentimento = false;
    const m = missao();
    const r = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos', daily_minimum: '0' });
    assert.equal(r.status, 200);
    assert.equal(m.direction, 'menos');
    assert.equal(m.daily_minimum, '0');
    assert.equal(m.urge_plan, undefined);
  });

  test('Duo: texto final do aviso de troca (Lanterna), sem título da missão', async () => {
    const webpush = require('web-push');
    const payloads = [];
    mock.method(webpush, 'sendNotification', async (_s, payload) => { payloads.push(JSON.parse(payload)); return {}; });
    state.comInscricao = true;
    try {
      missao({ mode: 'parceiro', partner_id: 2, title: 'Parar de fumar' });
      const r = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos' });
      assert.equal(r.status, 200);
      assert.equal(payloads.length, 1);
      assert.equal(payloads[0].title, 'A missão do seu Duo mudou.');
      assert.equal(payloads[0].body, 'Veja quando puder.');
      assert.doesNotMatch(JSON.stringify(payloads[0]), /fumar|Abra para ver/i);
    } finally {
      state.comInscricao = false;
      webpush.sendNotification.mock.restore();
    }
  });

  test('Duo: o parceiro é avisado pelo registro de avisos, sem título da missão', async () => {
    missao({ mode: 'parceiro', partner_id: 2, title: 'Parar de fumar' });
    const r = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos' });
    assert.equal(r.status, 200);
    assert.equal(r.body.partner_notified, true);
    assert.deepEqual(state.avisos, [{ user_id: 2, mission_id: 7, kind: 'direction_switch' }]);
    assert.equal(state.pushes, 1, 'o push passa pelas escolhas de avisos do parceiro');
    const push = state.queries.find((q) => /FROM push_subscriptions/i.test(q.text));
    assert.equal(push.params[0], 2);
    assert.match(push.text, /notifications_opt_in|to_jsonb|opt_in/i, 'só sai para quem aceitou avisos');
  });

  test('Duo: falha no aviso não desfaz a troca', async () => {
    missao({ mode: 'parceiro', partner_id: 2 });
    const original = state.avisos.push;
    state.avisos.push = () => { throw new Error('banco fora'); };
    try {
      const r = await chamar('POST', '/api/missions/7/direction', 1, { direction: 'menos' });
      assert.equal(r.status, 200);
      assert.equal(r.body.partner_notified, false);
      assert.equal(state.missoes.get(7).direction, 'menos');
    } finally {
      state.avisos.push = original;
    }
  });
});

describe('missão de parar: o que sai nas respostas', () => {
  test('direção e marca da troca saem; «quando der vontade» só para o dono', () => {
    for (const c of ['direction', 'urge_plan', 'direction_switched_at']) assert.ok(MISSION_COLUMNS_PUBLIC.includes(c), c);
    const linha = publicMission({ id: 7, user_id: 1, partner_id: 2, direction: 'menos', urge_plan: 'caminho', direction_switched_at: 'x', commitment_window: 'casa' });
    const dono = hideCommitmentWindow(linha, 1);
    assert.equal(dono.urge_plan, 'caminho');
    const parceiro = hideCommitmentWindow(linha, 2);
    assert.equal(parceiro.urge_plan, undefined);
    assert.equal(parceiro.commitment_window, undefined);
    assert.equal(parceiro.direction, 'menos');
    assert.equal(parceiro.direction_switched_at, 'x');
  });
});
