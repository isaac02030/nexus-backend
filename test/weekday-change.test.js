// Trocar os dias da semana de uma missão que já começou: a conta
// (lib/weekday-change.js) e a rota, com os casos negados. Banco simulado;
// nenhum banco real, nenhum push real. Corrida de verdade: weekday-history-pg.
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

const { planWeekdayChange } = require('../lib/weekday-change');
const { missionDayContextFor } = require('../lib/mission-days');
const missionsRouter = require('../routes/missions');

const LISBOA = 'Europe/Lisbon';
// Dia 1 = segunda, 07/12/2026. Dia 8 = 14/12, 15 = 21/12, 22 = 28/12, 29 = 04/01.
const MISSAO = { started_at: '2026-12-07T10:00:00Z', duration_days: 30, mission_weekdays: [1, 2, 3, 4, 5] };
const NOVOS = [2, 3, 4, 5, 6];
const planejar = (quando, extra = {}) => planWeekdayChange({
  mission: MISSAO, newDays: NOVOS, timezones: { own: LISBOA }, now: new Date(quando), ...extra
});

describe('troca dos dias: quando vale', () => {
  test('próxima segunda; hoje segunda vai para a da semana seguinte; domingo vale amanhã', () => {
    assert.deepEqual(planejar('2026-12-09T12:00:00Z'), { ok: true, fromDay: 8, startsOn: '2026-12-14' });
    assert.deepEqual(planejar('2026-12-07T12:00:00Z'), { ok: true, fromDay: 8, startsOn: '2026-12-14' });
    assert.deepEqual(planejar('2026-12-14T00:00:01Z'), { ok: true, fromDay: 15, startsOn: '2026-12-21' });
    assert.deepEqual(planejar('2026-12-13T23:59:59Z'), { ok: true, fromDay: 8, startsOn: '2026-12-14' });
    assert.deepEqual(planejar('2026-12-27T12:00:00Z'), { ok: true, fromDay: 22, startsOn: '2026-12-28' });
  });

  test('missão que não começou numa segunda: from_day cai numa segunda', () => {
    const mission = { ...MISSAO, started_at: '2026-12-10T10:00:00Z' }; // quinta
    assert.deepEqual(planejar('2026-12-12T12:00:00Z', { mission }), { ok: true, fromDay: 5, startsOn: '2026-12-14' });
  });

  test('fuso: o gravado manda; o do aparelho não adianta a troca, nem atinge um dia que já começou nele', () => {
    // 14/12 00:30 em Lisboa (segunda); em Nova York ainda é domingo.
    const now = '2026-12-14T00:30:00Z';
    assert.equal(planejar(now, { timezones: { own: 'America/New_York' } }).fromDay, 8);
    // Aparelho diz Nova York, fuso gravado é Lisboa, onde o Dia 8 já começou.
    assert.deepEqual(planejar(now, { timezones: { device: 'America/New_York', own: LISBOA } }),
      { ok: true, fromDay: 15, startsOn: '2026-12-21' });
    // Ao contrário: gravado Nova York (domingo), aparelho já na segunda.
    assert.equal(planejar(now, { timezones: { device: LISBOA, own: 'America/New_York' } }).fromDay, 15);
    // Sem fuso gravado, o do aparelho não prova nada: o Dia 8 já começou em Lisboa.
    assert.equal(planejar(now, { timezones: { device: 'America/New_York' } }).fromDay, 15);
    assert.equal(planejar(now, { timezones: {} }).fromDay, 15);
  });

  test('sem fuso gravado (dono ou par): conta pelo fuso mais adiantado e adia no máximo uma semana', () => {
    const domingo = '2026-12-13T16:00:00Z'; // segunda em Tóquio
    const quarta = '2026-12-09T12:00:00Z';
    for (const vazio of [null, undefined, '', 'Fuso/Inventado']) {
      const par = { own: LISBOA, partners: [vazio] };
      assert.equal(planejar(domingo, { timezones: par }).fromDay, 15);
      assert.equal(planejar(quarta, { timezones: par }).fromDay, 8, 'longe da segunda, nada muda');
      assert.equal(planejar(domingo, { timezones: { own: vazio, device: 'America/New_York' } }).fromDay, 15);
      assert.equal(planejar(quarta, { timezones: { own: vazio, device: LISBOA } }).fromDay, 8);
    }
  });

  test('sem fuso gravado: em nenhum fuso real a troca vale para um dia já começado', () => {
    const fusos = ['Pacific/Pago_Pago', 'America/New_York', 'America/St_Johns', LISBOA, 'Asia/Kolkata',
      'Asia/Tokyo', 'Pacific/Auckland', 'Pacific/Chatham', 'Pacific/Kiritimati'];
    for (const inicio of ['2026-12-07T00:20:00Z', '2026-12-07T10:00:00Z', '2026-12-07T23:40:00Z', '2027-03-22T10:00:00Z']) {
      const mission = { ...MISSAO, started_at: inicio };
      for (let h = 5 * 24; h < 8 * 24; h += 1) { // em volta da segunda seguinte
        const now = new Date(Date.parse(inicio) + h * 3600000);
        const certo = planejar(now, { mission });
        const plan = planejar(now, { mission, timezones: { own: LISBOA, partners: [null] } });
        const dono = planejar(now, { mission, timezones: { device: LISBOA } });
        assert.ok(plan.fromDay - certo.fromDay === 0 || plan.fromDay - certo.fromDay === 7);
        for (const zona of fusos) {
          const { dayNumber } = missionDayContextFor(mission, null, zona, now);
          assert.ok(plan.fromDay > dayNumber && dono.fromDay > dayNumber, `${inicio} +${h}h ${zona}`);
        }
      }
    }
  });

  test('Duo: o dia já começado pelo parceiro, em fuso adiantado, não muda', () => {
    const now = '2026-12-13T16:00:00Z'; // domingo em Lisboa; segunda em Tóquio
    assert.equal(planejar(now).fromDay, 8);
    assert.equal(planejar(now, { timezones: { own: LISBOA, partners: ['Asia/Tokyo'] } }).fromDay, 15);
    assert.equal(planejar(now, { timezones: { own: LISBOA, partners: ['America/Sao_Paulo'] } }).fromDay, 8);
  });

  test('um Dia já registrado nunca muda', () => {
    assert.equal(planejar('2026-12-13T12:00:00Z', { lastCheckinDay: 7 }).fromDay, 8);
    assert.equal(planejar('2026-12-13T12:00:00Z', { lastCheckinDay: 8 }).fromDay, 15);
  });

  test('mudança de hora (março) não erra o dia', () => {
    const mission = { ...MISSAO, started_at: '2027-03-15T10:00:00Z' };
    assert.deepEqual(planejar('2027-03-28T22:30:00Z', { mission }), { ok: true, fromDay: 15, startsOn: '2027-03-29' });
    assert.deepEqual(planejar('2027-03-28T23:30:00Z', { mission }), { ok: true, fromDay: 22, startsOn: '2027-04-05' });
  });

  test('última semana: recusa se não sobra dia da missão', () => {
    assert.equal(planejar('2027-01-03T12:00:00Z').fromDay, 29); // sobram segunda e terça; terça é dia
    // Dias 29 e 30 são segunda e terça: quarta a domingo não cabem.
    assert.deepEqual(planejar('2027-01-03T12:00:00Z', { newDays: [3, 4, 5, 6, 7] }), { ok: false, code: 'no_days_left' });
    assert.deepEqual(planejar('2027-01-04T12:00:00Z'), { ok: false, code: 'no_days_left' });
    assert.deepEqual(planejar('2027-02-04T12:00:00Z'), { ok: false, code: 'no_days_left' });
  });

  test('recusa quantidade diferente, os mesmos dias, missão sem dia livre e missão sem início', () => {
    const now = '2026-12-09T12:00:00Z';
    assert.deepEqual(planejar(now, { newDays: [1, 2, 3, 4] }), { ok: false, code: 'different_count', count: 5 });
    assert.deepEqual(planejar(now, { newDays: [1, 2, 3, 4, 5, 6] }), { ok: false, code: 'different_count', count: 5 });
    assert.equal(planejar(now, { newDays: [1, 2, 3, 4, 5] }).code, 'same_days');
    for (const mission_weekdays of [null, [1, 2, 3, 4, 5, 6, 7]]) {
      assert.equal(planejar(now, { mission: { ...MISSAO, mission_weekdays } }).code, 'no_free_days');
    }
    assert.equal(planejar(now, { mission: { ...MISSAO, started_at: null } }).code, 'mission_not_started');
  });

  test('todo dia e hora da missão: hoje e o passado ficam idênticos, e from_day é segunda', () => {
    const novo = (m, d) => ({ ...m, weekday_history: [{ from_day: d, days: NOVOS }] });
    for (let inicio = 7; inicio <= 13; inicio += 1) {
      const mission = { ...MISSAO, started_at: `2026-12-${String(inicio).padStart(2, '0')}T10:00:00Z` };
      for (let h = 1; h < 30 * 24; h += 5) {
        const now = new Date(Date.parse(mission.started_at) + h * 3600000);
        const plan = planejar(now, { mission });
        if (!plan.ok) { assert.equal(plan.code, 'no_days_left'); continue; }
        assert.equal(new Date(plan.startsOn + 'T00:00:00Z').getUTCDay(), 1);
        const a = missionDayContextFor(mission, null, LISBOA, now);
        const b = missionDayContextFor(novo(mission, plan.fromDay), null, LISBOA, now);
        assert.ok(plan.fromDay > a.dayNumber && plan.fromDay <= a.dayNumber + 7);
        for (let d = 1; d < plan.fromDay; d += 1) assert.equal(b.isMissionDay(d), a.isMissionDay(d));
      }
    }
  });
});

// ---------- a rota ----------
const st = {};
function handle(sql, params = []) {
  const text = String(sql).replace(/\s+/g, ' ').trim();
  st.sql.push(text);
  if (/^SELECT m\.id, m\.partner_id.* FOR UPDATE OF m$/.test(text)) {
    if (st.travaOcupada) throw Object.assign(new Error('trava'), { code: '55P03' });
    if (st.quebra) throw new Error('segredo interno');
    assert.match(text, /m\.id = \$1 AND m\.user_id = \$2/);
    const m = st.missao;
    if (!m || m.id !== params[0] || m.user_id !== params[1]) return { rows: [] };
    return { rows: [{ ...m, has_history_column: !st.sem032 }] };
  }
  if (/^UPDATE missions SET weekday_history/.test(text)) {
    assert.match(text, /status = 'active' AND weekday_history IS NULL/);
    if (st.chegouDepois) return { rows: [] };
    st.missao.weekday_history = JSON.parse(params[2]);
    return { rows: [{ ...st.missao }] };
  }
  if (/^SELECT MAX\(day_number\)/.test(text)) return { rows: [{ last_day: st.ultimo }] };
  if (/^INSERT INTO notification_log/.test(text)) {
    if (st.avisoFalha) throw new Error('aviso');
    st.avisos.push(params);
    return { rows: [{ id: 1 }] };
  }
  if (/^SELECT to_char\(reminder_time/.test(text)) return { rows: [{ timezone: st.fusos[params[0]] || null }] };
  return { rows: [] };
}

const app = express();
app.use(express.json());
app.use('/api/missions', missionsRouter);
let server;
async function trocar(corpo, { user = 1, id = 7, fuso, semLogin = false } = {}) {
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api/missions/${id}/weekdays`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(semLogin ? {} : { Authorization: `Bearer ${jwt.sign({ userId: user }, process.env.JWT_SECRET)}` }),
      ...(fuso ? { 'X-Timezone': fuso } : {})
    },
    body: JSON.stringify(corpo)
  });
  return { status: r.status, body: await r.json() };
}
const gravou = () => st.sql.some((s) => /^UPDATE missions/.test(s));

describe('troca dos dias: a rota', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({
      query: async (sql, params) => handle(sql, params), release() { st.soltos += 1; }
    }));
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-09T12:00:00Z') });
    await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
  });
  after(async () => {
    mock.timers.reset();
    mock.restoreAll();
    if (server) await new Promise((r) => server.close(r));
  });
  beforeEach(() => {
    mock.timers.setTime(Date.parse('2026-12-09T12:00:00Z'));
    Object.assign(st, {
      sql: [], avisos: [], fusos: { 1: LISBOA, 2: LISBOA }, ultimo: 3, soltos: 0,
      sem032: false, travaOcupada: false, quebra: false, chegouDepois: false, avisoFalha: false,
      missao: { ...MISSAO, id: 7, user_id: 1, partner_id: null, mode: 'solo', match_preference: null, status: 'active',
        matched: false, weekday_history: null, user_contact: 'privado' }
    });
  });

  test('troca: grava o número do Dia e os dias, em ordem; sem aviso no Solo', async () => {
    const r = await trocar({ mission_weekdays: [6, 5, 4, 3, 2] });
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.saved, r.body.from_day, r.body.starts_on], [true, 8, '2026-12-14']);
    assert.equal(r.body.message, 'Pronto. Os dias novos valem a partir de segunda-feira, 14/12.');
    assert.deepEqual(r.body.mission.weekday_history, [{ from_day: 8, days: NOVOS }]);
    assert.deepEqual(r.body.mission.mission_weekdays, [1, 2, 3, 4, 5]);
    assert.equal(r.body.mission.user_contact, undefined);
    assert.deepEqual(st.avisos, []);
    assert.ok(st.sql.includes("SET LOCAL lock_timeout = '3s'"));
    assert.equal(st.sql.filter((s) => /^UPDATE/.test(s)).length, 1);
    assert.equal(st.soltos, 1);
  });

  test('negado: sem login, outra pessoa, parceiro e missão que não existe', async () => {
    assert.equal((await trocar({ mission_weekdays: NOVOS }, { semLogin: true })).status, 401);
    Object.assign(st.missao, { mode: 'parceiro', partner_id: 2 });
    for (const quem of [{ user: 2 }, { user: 3 }, { id: 8 }, { id: 'x' }, { id: 0 }, { id: 99999999999 }]) {
      const r = await trocar({ mission_weekdays: NOVOS }, quem);
      assert.deepEqual([r.status, r.body.code], [404, 'not_found'], JSON.stringify(quem));
    }
    assert.equal(gravou(), false);
    assert.deepEqual(st.avisos, []);
  });

  test('negado: dias inválidos, repetidos, poucos ou ausentes', async () => {
    for (const dias of [undefined, null, 'x', {}, [], [1, 2], [1, 2, 3, 4, 4], [0, 1, 2, 3, 4], [1, 2, 3, 4, 8], [1, 2, 3, 4, '5'], [1.5, 2, 3, 4, 5]]) {
      const r = await trocar({ mission_weekdays: dias });
      assert.deepEqual([r.status, r.body.code], [400, 'invalid_weekdays'], JSON.stringify(dias));
      assert.ok(r.body.error);
    }
    assert.equal(st.sql.some((s) => /missions/.test(s)), false);
  });

  test('negado: cada regra, com o código e nada gravado', async () => {
    const casos = [
      [{ status: 'completed' }, 409, 'mission_not_active'],
      [{ status: 'abandoned' }, 409, 'mission_not_active'],
      [{ mode: 'rival', partner_id: 2 }, 409, 'rival_no_change'],
      [{ match_preference: 'rival' }, 409, 'rival_no_change'],
      [{ weekday_history: [{ from_day: 8, days: [1, 2, 3, 4, 6] }] }, 409, 'already_changed'],
      [{ mission_weekdays: null }, 409, 'no_free_days'],
      [{ mission_weekdays: [1, 2, 3] }, 400, 'different_count'],
      [{ mission_weekdays: NOVOS }, 400, 'same_days'],
      [{ started_at: null }, 409, 'mission_not_started'],
      [{ started_at: '2026-11-10T10:00:00Z' }, 409, 'no_days_left']
    ];
    const base = st.missao;
    for (const [muda, status, code] of casos) {
      st.missao = { ...base, ...muda };
      const r = await trocar({ mission_weekdays: NOVOS });
      assert.deepEqual([r.status, r.body.code], [status, code], JSON.stringify(muda));
      assert.ok(r.body.error);
      assert.equal(st.sql.at(-1), 'ROLLBACK');
    }
    assert.equal(gravou(), false);
    assert.equal(st.soltos, casos.length);
  });

  test('segunda troca: negada', async () => {
    assert.equal((await trocar({ mission_weekdays: NOVOS })).status, 200);
    const r = await trocar({ mission_weekdays: [1, 2, 3, 4, 6] });
    assert.deepEqual([r.status, r.body.code], [409, 'already_changed']);
    assert.deepEqual(st.missao.weekday_history, [{ from_day: 8, days: NOVOS }]);
    st.missao.weekday_history = null;
    st.chegouDepois = true;
    assert.equal((await trocar({ mission_weekdays: NOVOS })).body.code, 'already_changed');
  });

  test('sem a 032: 503 calmo; trava ocupada: 503; erro: 500 sem detalhe', async () => {
    st.sem032 = true;
    assert.deepEqual([(await trocar({ mission_weekdays: NOVOS })).status, gravou()], [503, false]);
    st.sem032 = false;
    st.travaOcupada = true;
    let r = await trocar({ mission_weekdays: NOVOS });
    assert.deepEqual([r.status, r.body.code], [503, 'busy']);
    st.travaOcupada = false;
    st.quebra = true;
    r = await trocar({ mission_weekdays: NOVOS });
    assert.equal(r.status, 500);
    assert.doesNotMatch(JSON.stringify(r.body), /segredo/);
  });

  test('Duo por convite: vale para os dois, um aviso neutro ao parceiro; falha do aviso não desfaz', async () => {
    Object.assign(st.missao, { mode: 'parceiro', partner_id: 2, title: 'Titulo privado' });
    st.avisoFalha = true;
    const r = await trocar({ mission_weekdays: NOVOS });
    assert.equal(r.status, 200);
    assert.equal(r.body.message, 'Pronto. Os dias novos valem para vocês dois a partir de segunda-feira, 14/12.');
    st.avisoFalha = false;
    st.missao.weekday_history = null;
    await trocar({ mission_weekdays: NOVOS });
    assert.deepEqual(st.avisos, [[2, 7, 'weekdays_change']]);
  });

  test('Duo por convite: olha o fuso do parceiro; par com missão de cada um, só o meu', async () => {
    mock.timers.setTime(Date.parse('2026-12-13T16:00:00Z'));
    st.fusos[2] = 'Asia/Tokyo';
    Object.assign(st.missao, { mode: 'parceiro', partner_id: 2 });
    assert.equal((await trocar({ mission_weekdays: NOVOS })).body.from_day, 15);
    Object.assign(st.missao, { matched: true, weekday_history: null });
    const r = await trocar({ mission_weekdays: NOVOS });
    assert.equal(r.body.from_day, 8);
    assert.doesNotMatch(r.body.message, /vocês/);
  });

  test('o fuso do aparelho atrasado não faz valer hoje', async () => {
    mock.timers.setTime(Date.parse('2026-12-14T08:00:00Z')); // segunda em Lisboa
    const r = await trocar({ mission_weekdays: NOVOS }, { fuso: 'Pacific/Pago_Pago' }); // ainda domingo
    assert.equal(r.body.from_day, 15);
    // O mesmo sem fuso gravado: antes, valia para hoje em Lisboa.
    st.fusos = {};
    Object.assign(st.missao, { weekday_history: null, started_at: '2026-12-07T12:00:00Z' });
    assert.equal((await trocar({ mission_weekdays: NOVOS }, { fuso: 'Pacific/Pago_Pago' })).body.from_day, 15);
  });

  test('Duo por convite: parceiro sem fuso gravado não perde um dia já começado', async () => {
    mock.timers.setTime(Date.parse('2026-12-13T16:00:00Z'));
    delete st.fusos[2];
    Object.assign(st.missao, { mode: 'parceiro', partner_id: 2 });
    assert.equal((await trocar({ mission_weekdays: NOVOS })).body.from_day, 15);
  });
});
