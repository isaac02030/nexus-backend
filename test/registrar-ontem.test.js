// Registrar ontem (Parte 3, 17/12): só ontem, uma vez, até 12h, sem editar.
// Banco simulado; a hora é controlada com mock.timers.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { splitDoneDays, startWeekdayFor, weekdayForDay } = require('../lib/mission-days');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const checkinsRouter = require('../routes/checkins');

const app = express();
app.use(express.json());
app.use('/api/checkins', checkinsRouter);

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

const state = {
  queries: [], inserirRecusa: false, jaFeitoOntem: false, diasAtras: 9, semColuna: false, status: 'active', dono: 1, linhasGet: [],
  // Para os testes de 17/12 (Dédalo): fuso gravado, dias da missão, início fixo,
  // linhas da sequência e os dias gravados (para a conclusão do Dia 30).
  fusoSalvo: 'Europe/Lisbon', weekdays: null, inicio: null, linhasStreak: [], inseridos: []
};
const MISSAO = {
  id: 7, partner_id: null, duration_days: 30,
  get user_id() { return state.dono; },
  get status() { return state.status; },
  get started_at() { return state.inicio || new Date(Date.now() - state.diasAtras * 24 * 60 * 60 * 1000).toISOString(); },
  get mission_weekdays() { return state.weekdays; },
  proof_mode: 'self_report', title: 'Ler'
};

function handle(sql, params = []) {
  const texto = normalize(sql);
  state.queries.push({ texto, params });
  if (/FROM missions/i.test(texto)) return { rows: [{ ...MISSAO }] };
  if (/FROM users/i.test(texto)) return { rows: [{ timezone: state.fusoSalvo, reminder_time: '08:00' }] };
  if (/^SELECT completed FROM checkins/i.test(texto)) return { rows: state.jaFeitoOntem ? [{ completed: true }] : [] };
  if (/^SELECT day_number, completed, is_difficult, created_at/i.test(texto)) return { rows: state.linhasStreak };
  // checkMissionCompletion (Solo): existe dia feito >= o último dia?
  if (/^SELECT 1 FROM checkins/i.test(texto)) {
    return { rows: state.inseridos.some((dia) => dia >= Number(params[2])) ? [{ '?column?': 1 }] : [] };
  }
  if (/^SELECT c\.\*, u\.username FROM checkins c/i.test(texto)) return { rows: state.linhasGet };
  if (/^INSERT INTO checkins/i.test(texto)) {
    if (state.semColuna) throw Object.assign(new Error('coluna'), { code: '42703' });
    if (state.inserirRecusa) return { rows: [] };
    state.inseridos.push(Number(params[2]));
    return { rows: [{ id: 1, mission_id: 7, user_id: 1, day_number: Number(params[2]), completed: true, logged_late: true, created_at: new Date() }] };
  }
  return { rows: [], rowCount: 0 };
}

let server;
let baseUrl;
const token = jwt.sign({ userId: 1 }, process.env.JWT_SECRET);

async function registrar(corpo, extras = {}) {
  const r = await fetch(baseUrl + '/api/checkins', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...extras },
    body: JSON.stringify(corpo)
  });
  const texto = await r.text();
  return { status: r.status, body: texto ? JSON.parse(texto) : {} };
}

describe('registrar ontem', { concurrency: 1 }, () => {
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
    state.inserirRecusa = false;
    state.jaFeitoOntem = false;
    state.diasAtras = 9;
    state.semColuna = false;
    state.status = 'active';
    state.dono = 1;
    state.fusoSalvo = 'Europe/Lisbon';
    state.weekdays = null;
    state.inicio = null;
    state.linhasStreak = [];
    state.inseridos = [];
  });

  test('for_day inválido: 400', async () => {
    const r = await registrar({ mission_id: 7, for_day: '2' });
    assert.equal(r.status, 400);
  });

  test('ontem com dia difícil: 400', async () => {
    const r = await registrar({ mission_id: 7, for_day: 'yesterday', difficult: true, minimum_done: true });
    assert.equal(r.status, 400);
  });

  test('depois das 12h: 400', async () => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T13:00:00') });
    try {
      const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(r.status, 400);
      assert.match(r.body.error, /12h/);
    } finally {
      mock.timers.reset();
    }
  });

  test('11h59 ainda dá: 201', async () => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T11:59:00') });
    try {
      const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(r.status, 201);
    } finally {
      mock.timers.reset();
    }
  });

  test('12h01 já não dá: 400', async () => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T12:01:00') });
    try {
      const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(r.status, 400);
    } finally {
      mock.timers.reset();
    }
  });

  test('Dia 0 (missão começou hoje): 400', async () => {
    state.diasAtras = 0;
    const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
    assert.equal(r.status, 400);
  });

  test('ontem já registrado: 400', async () => {
    state.jaFeitoOntem = true;
    const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
    assert.equal(r.status, 400);
  });

  test('missão terminada: 400', async () => {
    state.status = 'completed';
    const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
    assert.equal(r.status, 400);
  });

  test('não participante: 404', async () => {
    state.dono = 2;
    const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
    assert.equal(r.status, 404);
  });

  test('ontem ok antes das 12h: 201 com logged_late e ON CONFLICT DO NOTHING', async () => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T09:00:00') });
    try {
      const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(r.status, 201);
      assert.equal(r.body.logged_late, true);
      const inserir = state.queries.find((q) => /^INSERT INTO checkins/i.test(q.texto));
      assert.ok(inserir, 'não inseriu');
      assert.match(inserir.texto, /ON CONFLICT \(mission_id, user_id, day_number\) DO NOTHING/);
      assert.doesNotMatch(inserir.texto, /DO UPDATE/);
      assert.match(inserir.texto, /logged_late/);
    } finally {
      mock.timers.reset();
    }
  });

  test('Dia 30 ontem: aceita e conclui', async () => {
    state.diasAtras = 30;
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T09:00:00') });
    try {
      const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(r.status, 201);
      assert.equal(r.body.day, 30);
    } finally {
      mock.timers.reset();
    }
  });

  test('Passou do último dia: 400', async () => {
    state.diasAtras = 40;
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T09:00:00') });
    try {
      const r = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(r.status, 400);
    } finally {
      mock.timers.reset();
    }
  });

  test('GET do parceiro: só o booleano logged_late, sem hora nem nota', async () => {
    state.linhasGet = [{ mission_id: 7, user_id: 2, username: 'par', day_number: 3, completed: true, is_difficult: false, note: 'segredo', logged_late: true, created_at: '2026-12-16T22:00:00Z' }];
    const r = await fetch(baseUrl + '/api/checkins/7', { headers: { Authorization: 'Bearer ' + token } });
    const j = await r.json();
    const item = j.progress[2].checkins[0];
    assert.equal(item.logged_late, true);
    assert.equal(item.created_at, undefined);
    assert.equal(item.note, undefined);
  });

  test('a trilha: check-in tardio não cobre o dia do created_at', () => {
    const inicio = new Date('2026-12-01T12:00:00Z').toISOString();
    const rows = [
      { day_number: 3, completed: true, logged_late: true, created_at: '2026-12-05T12:00:00Z' },
      { day_number: 4, completed: true, created_at: '2026-12-06T12:00:00Z' }
    ];
    const { stored, forMisses } = splitDoneDays(rows, inicio, 'Europe/Lisbon', 7);
    assert.ok(stored.has(3) && stored.has(4));
    assert.ok(forMisses.has(3) && forMisses.has(4));
    assert.ok(!forMisses.has(5), 'o dia em que o tardio foi criado não podia ficar coberto');
  });

  // ---------- Testes pedidos na releitura do Argos (a4d3954), 17/12 ----------

  async function sequencia() {
    const r = await fetch(baseUrl + '/api/checkins/7/streak', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(r.status, 200);
    return r.json();
  }

  test('chamador real (GET /streak): o dia registrado depois não ganha o dia seguinte de graça', async () => {
    // Início 01/12 13h Lisboa; hoje 08/12 = Dia 8. Dias 1–5 no dia, Dia 6
    // registrado na manhã do Dia 7, Dia 7 sem nada, Dia 8 feito hoje.
    state.inicio = '2026-12-01T13:00:00Z';
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-08T15:00:00Z') });
    try {
      const noDia = (d) => ({ day_number: d, completed: true, is_difficult: false, logged_late: null, created_at: `2026-12-0${d}T18:00:00Z` });
      const base = [1, 2, 3, 4, 5].map(noDia);
      const hoje = noDia(8);

      state.linhasStreak = [...base, { day_number: 6, completed: true, is_difficult: false, logged_late: true, created_at: '2026-12-07T09:00:00Z' }, hoje];
      const tardio = await sequencia();
      const sql = state.queries.find((q) => /^SELECT day_number, completed, is_difficult, created_at/i.test(q.texto));
      assert.ok(sql, 'a rota não leu a sequência');
      assert.match(sql.texto, /logged_late/);

      state.linhasStreak = [...base, noDia(6), hoje];
      const naHora = await sequencia();

      // Mesma linha tardia sem a marca: aí o Dia 7 seria coberto pelo created_at.
      state.linhasStreak = [...base, { day_number: 6, completed: true, is_difficult: false, logged_late: null, created_at: '2026-12-07T09:00:00Z' }, hoje];
      const semMarca = await sequencia();

      assert.equal(tardio.day, 8);
      assert.equal(tardio.streak, 1, 'o Dia 7 (vazio) tinha de quebrar a sequência');
      assert.deepEqual(tardio, naHora, 'registrar depois não pode dar nada além de registrar no dia');
      assert.equal(semMarca.streak, 8, 'controle: sem logged_late o created_at cobriria o Dia 7');
      assert.ok(tardio.brio < semMarca.brio);
    } finally {
      mock.timers.reset();
    }
  });

  test('fuso gravado vence o do pedido: X-Timezone falso não estica a janela das 12h', async () => {
    // 13h em Lisboa (janela fechada) = 05h em Los Angeles, ainda 17/12.
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T13:00:00Z') });
    try {
      const negado = await registrar({ mission_id: 7, for_day: 'yesterday' }, { 'X-Timezone': 'America/Los_Angeles' });
      assert.equal(negado.status, 400);
      assert.match(negado.body.error, /12h/);
      assert.ok(!state.queries.some((q) => /^INSERT INTO checkins/i.test(q.texto)), 'não podia gravar');

      // Controle: sem fuso gravado, o do pedido é usado (risco documentado no PR #82).
      state.fusoSalvo = null;
      state.queries = [];
      const semSalvo = await registrar({ mission_id: 7, for_day: 'yesterday' }, { 'X-Timezone': 'America/Los_Angeles' });
      assert.equal(semSalvo.status, 201);
    } finally {
      mock.timers.reset();
    }
  });

  test('ontem era dia livre da missão: 400 e nada gravado', async () => {
    // O dia da semana vem da data local do Dia 1 no fuso (startWeekdayFor) + N - 1.
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T09:00:00Z') });
    try {
      const inicio = MISSAO.started_at; // diasAtras = 9 -> hoje é o Dia 10
      const semanaOntem = weekdayForDay(startWeekdayFor(inicio, 'Europe/Lisbon'), 9);
      assert.equal(semanaOntem, 3, '16/12/2026 é quarta-feira');
      const semOntem = [1, 2, 3, 4, 5, 6, 7].filter((d) => d !== semanaOntem);

      state.weekdays = semOntem;
      const negado = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(negado.status, 400);
      assert.match(negado.body.error, /dia livre/);
      assert.ok(!state.queries.some((q) => /^INSERT INTO checkins/i.test(q.texto)), 'não podia gravar');

      // Controle: com ontem entre os dias da missão, passa.
      state.weekdays = [semanaOntem, ...semOntem.slice(0, 3)];
      state.queries = [];
      const aceito = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(aceito.status, 201);
      assert.equal(aceito.body.day, 9);
    } finally {
      mock.timers.reset();
    }
  });

  test('Dia 30 ontem conclui a missão (status completed); Dia 29 ontem não', async () => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T09:00:00Z') });
    try {
      const concluiu = () => state.queries.some((q) => /^UPDATE missions SET status = 'completed' WHERE id = \$1$/.test(q.texto) && Number(q.params[0]) === 7);

      state.diasAtras = 29; // hoje Dia 30, ontem Dia 29
      const r29 = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(r29.status, 201);
      assert.equal(r29.body.day, 29);
      assert.equal(concluiu(), false, 'o Dia 29 não conclui');

      state.queries = [];
      state.inseridos = [];
      state.diasAtras = 30; // hoje Dia 31, ontem Dia 30
      const r30 = await registrar({ mission_id: 7, for_day: 'yesterday' });
      assert.equal(r30.status, 201);
      assert.equal(r30.body.day, 30);
      assert.equal(concluiu(), true, 'o Dia 30 registrado ontem tinha de concluir a missão');
      const ordem = state.queries.map((q) => q.texto);
      const iUpdate = ordem.findIndex((t) => /^UPDATE missions SET status = 'completed'/.test(t));
      assert.ok(iUpdate < ordem.indexOf('COMMIT'), 'a conclusão entra na mesma transação');
    } finally {
      mock.timers.reset();
    }
  });
});
