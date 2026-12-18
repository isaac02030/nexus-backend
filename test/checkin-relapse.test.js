// Recaída na missão de parar (Parte 5, 18/12; migração 026 só escrita):
// o dia conta, a sequência não zera, a marca é só do autor. Banco simulado.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const checkinsRouter = require('../routes/checkins');

const app = express();
app.use(express.json());
app.use('/api/checkins', checkinsRouter);

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

const state = { queries: [], semColuna: false, semColunaCheckin: false, consentimento: true, leiturasConsentimento: [], preferencia: null, direcao: 'menos', modo: 'solo', status: 'active', diasAtras: 4, dias: new Map(), linhasGet: [] };
const MISSAO = {
  id: 7, user_id: 1, duration_days: 30, proof_mode: 'text_note', title: 'Parar de fumar', mission_weekdays: null,
  get partner_id() { return state.modo === 'solo' ? null : 2; },
  get mode() { return state.modo; },
  get match_preference() { return state.preferencia; },
  get status() { return state.status; },
  get direction() { return state.direcao; },
  get started_at() { return new Date(Date.now() - state.diasAtras * 24 * 60 * 60 * 1000).toISOString(); }
};

function linha(dia) {
  return { id: dia, mission_id: 7, user_id: 1, day_number: dia, completed: true, is_difficult: false, created_at: new Date(), ...state.dias.get(dia) };
}

function handle(sql, params = []) {
  const texto = normalize(sql);
  state.queries.push({ texto, params });
  if (/FROM missions/i.test(texto)) {
    const { direction, ...m } = { ...MISSAO };
    // SELECT * traz a coluna só depois da 026.
    if (!state.semColuna && state.direcao !== undefined) m.direction = direction;
    return { rows: [m] };
  }
  if (/health_consent_at/.test(texto)) {
    state.leiturasConsentimento.push(texto);
    return { rows: [{ has_column: !state.semColuna, decided_at: state.consentimento ? '2026-12-18T09:00:00Z' : null, version: 'saude-parar-1' }] };
  }
  if (/FROM users/i.test(texto)) return { rows: [{ timezone: 'Europe/Lisbon', reminder_time: '08:00', note_consent: true }] };
  if (/^SELECT completed FROM checkins/i.test(texto)) {
    const d = state.dias.get(Number(params[2]));
    return { rows: d ? [{ completed: true }] : [] };
  }
  if (/^SELECT day_number, completed, is_difficult, created_at/i.test(texto)) {
    return { rows: [...state.dias.keys()].sort((a, b) => a - b).map((dia) => ({ ...linha(dia), relapse: state.dias.get(dia).relapse === true })) };
  }
  if (/^SELECT c\.\*, u\.username FROM checkins c/i.test(texto)) return { rows: state.linhasGet };
  if (/^INSERT INTO checkins/i.test(texto)) {
    const comMarca = /\brelapse\b/.test(texto);
    if (comMarca && (state.semColuna || state.semColunaCheckin)) throw Object.assign(new Error('coluna'), { code: '42703' });
    const dia = Number(params[2]);
    const antes = state.dias.get(dia) || {};
    const novo = { ...antes, relapse: comMarca && /relapse = true|true\)/.test(texto) ? true : antes.relapse === true };
    state.dias.set(dia, novo);
    return { rows: [{ ...linha(dia), relapse: novo.relapse }] };
  }
  return { rows: [], rowCount: 0 };
}

let server;
let baseUrl;
const token = (id) => jwt.sign({ userId: id }, process.env.JWT_SECRET);

async function chamar(metodo, caminho, corpo, user = 1) {
  const r = await fetch(baseUrl + caminho, {
    method: metodo,
    headers: { Authorization: 'Bearer ' + token(user), 'Content-Type': 'application/json' },
    body: corpo === undefined ? undefined : JSON.stringify(corpo)
  });
  const texto = await r.text();
  return { status: r.status, body: texto ? JSON.parse(texto) : {} };
}
const insercoes = () => state.queries.filter((q) => /^INSERT INTO checkins/i.test(q.texto));

describe('recaída na missão de parar', { concurrency: 1 }, () => {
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
    state.semColuna = false;
    state.semColunaCheckin = false;
    state.consentimento = true;
    state.leiturasConsentimento = [];
    state.preferencia = null;
    state.direcao = 'menos';
    state.modo = 'solo';
    state.status = 'active';
    state.diasAtras = 4;
    state.dias = new Map();
    state.linhasGet = [];
  });

  test('registra o dia com a marca, sem exigir a prova escrita', async () => {
    const r = await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true });
    assert.equal(r.status, 201);
    assert.equal(r.body.relapse, true);
    assert.equal(r.body.checkin.completed, true);
    assert.equal(r.body.message, 'Registrado. Passar do limite não zera seus dias. Amanhã continua.');
    assert.match(insercoes()[0].texto, /is_difficult, relapse\)/);
  });

  test('a sequência não zera: dias antes e o dia da recaída contam', async () => {
    for (const dia of [1, 2, 3, 4]) state.dias.set(dia, {});
    await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true, note: 'passei do limite' });
    const hoje = [...state.dias.keys()].sort((a, b) => b - a)[0];
    const r = await chamar('GET', '/api/checkins/7/streak');
    assert.equal(r.status, 200);
    assert.equal(hoje, 5);
    assert.equal(r.body.streak, 5, 'a recaída de hoje soma, não zera');
    assert.equal(r.body.today_done, true);
    assert.deepEqual(r.body.relapse_days, [hoje]);
  });

  test('check-in comum continua sem a coluna nova (funciona antes da 026)', async () => {
    state.semColuna = true;
    const r = await chamar('POST', '/api/checkins', { mission_id: 7, note: 'fiquei no limite hoje' });
    assert.equal(r.status, 201);
    assert.doesNotMatch(insercoes()[0].texto, /relapse/);
  });

  test('antes da 026: recaída dá 400 (nenhuma missão é de parar); com coluna faltando no INSERT, 503', async () => {
    state.semColuna = true;
    const r = await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'relapse_only_stop');
    assert.equal(insercoes().length, 0);
    // Coluna da missão existe, a do check-in não: 503 calmo, nada gravado.
    state.semColuna = false;
    state.semColunaCheckin = true;
    const r2 = await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true });
    assert.equal(r2.status, 503);
    assert.equal(r2.body.code, 'relapse_unavailable');
    assert.equal(state.dias.size, 0);
  });

  test('nega recaída em missão de começar ou antiga', async () => {
    for (const direcao of ['mais', null, undefined]) {
      state.direcao = direcao;
      const r = await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true });
      assert.equal(r.status, 400, String(direcao));
      assert.equal(r.body.code, 'relapse_only_stop');
    }
    assert.equal(insercoes().length, 0);
  });

  test('nega recaída no Rival', async () => {
    state.modo = 'rival';
    const r = await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'relapse_rival');
    assert.equal(insercoes().length, 0);
  });

  test('nega recaída junto do dia difícil ou do registro de ontem', async () => {
    const dificil = await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true, difficult: true, minimum_done: true });
    assert.equal(dificil.status, 400);
    assert.equal(dificil.body.code, 'relapse_with_difficult');
    const ontem = await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true, for_day: 'yesterday' });
    assert.equal(ontem.status, 400);
    assert.equal(ontem.body.code, 'relapse_yesterday');
    assert.equal(insercoes().length, 0);
  });

  test('nega valor que não é sim/não', async () => {
    for (const relapse of ['true', 1, 'sim', {}]) {
      const r = await chamar('POST', '/api/checkins', { mission_id: 7, relapse });
      assert.equal(r.status, 400, JSON.stringify(relapse));
      assert.equal(r.body.code, 'invalid_relapse');
    }
    assert.equal(insercoes().length, 0);
  });

  test('nega missão que não está ativa', async () => {
    state.status = 'completed';
    const r = await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true });
    assert.equal(r.status, 400);
    assert.equal(insercoes().length, 0);
  });

  test('crise na nota da recaída: nota descartada, ajuda junto', async () => {
    const r = await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true, note: 'quero me matar' });
    assert.equal(r.body.crisis, true);
    assert.equal(r.status, 201);
    assert.equal(insercoes()[0].params[3], null, 'nota de crise nunca é gravada');
  });

  test('a marca da recaída é só do autor: o parceiro vê só o dia', async () => {
    state.modo = 'parceiro';
    state.linhasGet = [
      { user_id: 1, username: 'a', day_number: 3, completed: true, is_difficult: false, relapse: true, note: 'n', created_at: new Date() }
    ];
    const autor = await chamar('GET', '/api/checkins/7', undefined, 1);
    assert.equal(autor.body.progress[1].checkins[0].relapse, true);
    const parceiro = await chamar('GET', '/api/checkins/7', undefined, 2);
    const item = parceiro.body.progress[1].checkins[0];
    assert.equal(item.completed, true);
    assert.equal(item.relapse, undefined);
    assert.equal(item.note, undefined);
  });

  test('sem o consentimento de saúde: 403 calmo e nada gravado', async () => {
    state.consentimento = false;
    const r = await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true, note: 'passei do limite' });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'health_consent_required');
    assert.equal(r.body.error, 'A marca «passei do limite» só é guardada com a sua autorização. Você pode registrar o dia normalmente.');
    assert.equal(insercoes().length, 0);
    assert.equal(state.dias.size, 0);
    assert.ok(state.queries.some((q) => q.texto === 'ROLLBACK'));
  });

  test('sem o consentimento, o check-in comum da missão de parar funciona', async () => {
    state.consentimento = false;
    const r = await chamar('POST', '/api/checkins', { mission_id: 7, note: 'fiquei no limite hoje' });
    assert.equal(r.status, 201);
    assert.doesNotMatch(insercoes()[0].texto, /relapse/);
    assert.equal(state.leiturasConsentimento.length, 0, 'o check-in comum nem lê o consentimento de saúde');
  });

  test('o consentimento é lido com a linha da pessoa travada, antes de gravar', async () => {
    await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true });
    const ordem = state.queries.map((q) => q.texto);
    const trava = ordem.findIndex((t) => /FROM users/.test(t) && /FOR SHARE/.test(t));
    const leitura = ordem.findIndex((t) => /health_consent_at/.test(t));
    const grava = ordem.findIndex((t) => /^INSERT INTO checkins/.test(t));
    assert.ok(trava >= 0 && trava < leitura && leitura < grava, `${trava} ${leitura} ${grava}`);
  });

  test('nega recaída no Rival que espera par (match_preference), como a troca', async () => {
    state.preferencia = 'rival';
    const r = await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'relapse_rival');
    assert.equal(insercoes().length, 0);
  });

  test('o dia de recaída soma o mesmo ponto de um dia comum', async () => {
    await chamar('POST', '/api/checkins', { mission_id: 7, relapse: true });
    const recaida = state.queries.filter((q) => /^UPDATE missions SET (user|partner)_score/.test(q.texto)).map((q) => q.texto);
    state.queries = [];
    state.dias = new Map();
    await chamar('POST', '/api/checkins', { mission_id: 7, note: 'fiquei no limite hoje' });
    const comum = state.queries.filter((q) => /^UPDATE missions SET (user|partner)_score/.test(q.texto)).map((q) => q.texto);
    assert.equal(recaida.length, 1);
    assert.deepEqual(recaida, comum);
  });
});
