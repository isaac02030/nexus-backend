// Pausa dos avisos por 24 h (PR 86): o agendador e as rotas.
// Casos negados (Dédalo, 22/12), banco simulado (nunca banco real):
//   (e) em pausa, o agendador não manda nada; pausa vencida, volta sozinho;
//       a pausa de uma pessoa não cala a outra da dupla;
//   rotas POST/DELETE /api/users/me/reminders/pause: 401 sem login e só o
//   id do token (nunca o do corpo).
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const webpush = require('web-push');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

const pushes = [];
const pausas = new Map();      // id -> reminders_paused_until (ISO) ou null
const routeUpdates = [];       // consultas de pausa/retomada vindas da rota
let currentMission = null;
let lastUserId = null;
let falharLeitura = false;   // false, ou o código do erro ao ler a pausa
const leiturasFalhas = new Set(); // ids cuja leitura falha (vazio = todos)

const normalize = (sql) => String(sql).replace(/\s+/g, ' ').trim();

function handleQuery(sql, params = []) {
  const text = normalize(sql);

  if (/^SELECT to_jsonb\(users\)->>'reminders_paused_until' AS pausado_ate FROM users WHERE id = \$1$/.test(text)) {
    if (falharLeitura && (leiturasFalhas.size === 0 || leiturasFalhas.has(Number(params[0])))) {
      throw Object.assign(new Error('falha simulada ao ler a pausa'), { code: falharLeitura });
    }
    return { rows: [{ pausado_ate: pausas.has(Number(params[0])) ? pausas.get(Number(params[0])) : null }] };
  }
  if (/^UPDATE users SET reminders_paused_until = GREATEST\(coalesce\(reminders_paused_until, NOW\(\)\), NOW\(\) \+ make_interval\(hours => \$2\)\) WHERE id = \$1 RETURNING reminders_paused_until$/.test(text)) {
    routeUpdates.push({ kind: 'pause', params });
    // Avalia o GREATEST com o relógio do teste (ROUTE_NOW).
    const id = Number(params[0]);
    const novo = new Date(ROUTE_NOW.getTime() + params[1] * 3600 * 1000);
    const atual = pausas.get(id) ? new Date(pausas.get(id)) : ROUTE_NOW;
    const fim = (atual > novo ? atual : novo).toISOString();
    pausas.set(id, fim);
    return { rows: [{ reminders_paused_until: fim }] };
  }
  if (/^UPDATE users SET reminders_paused_until = NULL WHERE id = \$1 RETURNING/.test(text)) {
    routeUpdates.push({ kind: 'resume', params });
    return { rows: [{ reminders_paused_until: null }] };
  }
  if (/^ALTER TABLE users/i.test(text) || /^CREATE TABLE IF NOT EXISTS notification_log/i.test(text)) return { rows: [], rowCount: 0 };
  if (/FROM missions m/i.test(text)) return { rows: currentMission ? [currentMission] : [] };
  if (/FROM checkins/i.test(text)) return { rows: [] };
  if (/created_at AT TIME ZONE/i.test(text)) return { rows: [] };
  if (/FROM notification_log/i.test(text)) return { rows: [] };
  if (/FROM push_subscriptions/i.test(text)) {
    lastUserId = params[0];
    return { rows: [{ endpoint: 'https://push.example.test/sub', p256dh: 'chave-de-teste', auth: 'auth-de-teste' }] };
  }
  if (/^INSERT INTO notification_log/i.test(text)) return { rows: [], rowCount: 1 };
  throw new Error(`SQL inesperada no teste: ${text}`);
}

// Mesma dupla de test/reminder-sweep.test.js: às 02:30 UTC de 08/11 só o
// usuário 1 (São Paulo, 23:00) está na hora do aviso; às 03:30 só o 2.
function mission(overrides) {
  return {
    id: 10, title: 'constancia', mode: 'duo',
    started_at: new Date('2026-11-01T15:00:00.000Z'), duration_days: 7,
    user_id: 1, partner_id: 2,
    user_reminder_time: '23:00', user_timezone: 'America/Sao_Paulo',
    partner_reminder_time: '02:00', partner_timezone: 'Europe/Lisbon',
    user_reminders_on: true, partner_reminders_on: true,
    ...overrides
  };
}
const AGORA_U1 = new Date('2026-11-08T02:30:00.000Z');
const ROUTE_NOW = new Date('2026-12-22T09:00:00.000Z');

const pushesFor = (userId) => pushes.filter((p) => p.userId === userId);

let runReminderSweep;
let server;
let baseUrl;

before(async () => {
  mock.method(Pool.prototype, 'query', withAuthDb(handleQuery, { missing: (id) => id === 99 }));
  mock.method(webpush, 'sendNotification', async (_subscription, payload) => {
    pushes.push({ userId: lastUserId, ...JSON.parse(payload) });
  });
  ({ runReminderSweep } = require('../routes/notifications'));
  const app = express();
  app.use(express.json());
  app.use('/api/users', require('../routes/users'));
  await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  require('../routes/notifications').stopReminderScheduler();
  mock.restoreAll();
  if (server) await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  pushes.length = 0;
  pausas.clear();
  routeUpdates.length = 0;
  falharLeitura = false;
  leiturasFalhas.clear();
  currentMission = mission();
});

describe('(e) agendador de lembretes com pausa', { concurrency: 1 }, () => {
  test('controle: sem pausa, o aviso das 23:00 sai para o usuário 1', async () => {
    await runReminderSweep(AGORA_U1);
    assert.equal(pushesFor(1).length, 1);
  });

  test('negado: em pausa (ex.: crise), nada sai para a pessoa', async () => {
    pausas.set(1, '2026-11-09T00:00:00.000Z'); // acaba depois de agora
    await runReminderSweep(AGORA_U1);
    assert.deepEqual(pushes, []);
  });

  test('pausa vencida: os avisos voltam sozinhos', async () => {
    pausas.set(1, '2026-11-08T02:29:00.000Z'); // venceu 1 min antes
    await runReminderSweep(AGORA_U1);
    assert.equal(pushesFor(1).length, 1);
  });

  test('a pausa de um não cala o outro da dupla', async () => {
    // Às 03:30 UTC os dois estão na hora do aviso: o usuário 1 às 00:30 em
    // São Paulo e o parceiro às 12:30 em Tóquio.
    const agora = new Date('2026-11-08T03:30:00.000Z');
    currentMission = mission({
      user_reminder_time: '00:30', partner_reminder_time: '12:00',
      partner_timezone: 'Asia/Tokyo', duration_days: 30
    });
    await runReminderSweep(agora);
    assert.ok(pushesFor(1).length >= 1, 'controle: sem pausa o usuário 1 recebe');
    assert.ok(pushesFor(2).length >= 1, 'controle: sem pausa o parceiro recebe');

    pushes.length = 0;
    pausas.set(1, '2026-11-09T00:00:00.000Z');
    await runReminderSweep(agora);
    assert.equal(pushesFor(1).length, 0, 'em pausa nada sai');
    assert.ok(pushesFor(2).length >= 1, 'o parceiro sem pausa continua recebendo');
  });

  test('pausa do parceiro não cala o usuário 1', async () => {
    pausas.set(2, '2026-11-09T00:00:00.000Z');
    await runReminderSweep(AGORA_U1);
    assert.equal(pushesFor(1).length, 1);
  });

  test('antes da 027 (coluna ausente): sem pausa, avisos seguem e nada quebra', async () => {
    // Comportamento conhecido e documentado no PR: sem a 027, a pausa de
    // crise não tem efeito. Este teste só garante que o agendador não cai.
    falharLeitura = '42703';
    await runReminderSweep(AGORA_U1);
    assert.equal(pushesFor(1).length, 1);
  });

  test('negado: erro de banco ao ler a pausa (fora a 027 ausente) = silêncio, sem log', async () => {
    const logs = [];
    for (const m of ['log', 'info', 'warn', 'error']) mock.method(console, m, (...a) => logs.push(a.join(' ')));
    try {
      for (const code of ['57014', 'ECONNRESET', undefined]) {
        pushes.length = 0;
        falharLeitura = code === undefined ? 'sem-codigo' : code;
        await runReminderSweep(AGORA_U1);
        assert.deepEqual(pushes, [], `com erro ${code} nada pode sair`);
      }
    } finally {
      for (const m of ['log', 'info', 'warn', 'error']) console[m].mock.restore();
    }
    assert.deepEqual(logs, [], 'nada vai para o log');
  });

  test('falha ao ler a pausa de um não cala o outro da dupla', async () => {
    const agora = new Date('2026-11-08T03:30:00.000Z');
    currentMission = mission({
      user_reminder_time: '00:30', partner_reminder_time: '12:00',
      partner_timezone: 'Asia/Tokyo', duration_days: 30
    });
    falharLeitura = '57014';
    leiturasFalhas.add(1);
    await runReminderSweep(agora);
    assert.equal(pushesFor(1).length, 0);
    assert.ok(pushesFor(2).length >= 1);
  });
});

describe('rotas POST/DELETE /api/users/me/reminders/pause', { concurrency: 1 }, () => {
  const tokenFor = (userId) => jwt.sign({ userId }, process.env.JWT_SECRET);
  async function call(method, { token, body } = {}) {
    const response = await fetch(`${baseUrl}/api/users/me/reminders/pause`, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : {} };
  }

  test('negado: sem login, 401 e nada gravado (pausar e retomar)', async () => {
    assert.equal((await call('POST')).status, 401);
    assert.equal((await call('DELETE')).status, 401);
    assert.equal((await call('POST', { token: 'lixo' })).status, 401);
    assert.deepEqual(routeUpdates, []);
  });

  test('negado: conta que não existe mais (ex-participante), 401 e nada gravado', async () => {
    assert.equal((await call('POST', { token: tokenFor(99) })).status, 401);
    assert.deepEqual(routeUpdates, []);
  });

  test('pausar usa só o id do token, mesmo com outro id no corpo', async () => {
    const res = await call('POST', { token: tokenFor(5), body: { user_id: 6, userId: 6, id: 6 } });
    assert.equal(res.status, 200);
    assert.equal(res.body.paused, true);
    assert.deepEqual(routeUpdates, [{ kind: 'pause', params: [5, 24] }]);
  });

  test('botão com GREATEST: não encurta uma pausa maior já gravada', async () => {
    pausas.set(5, '2026-12-25T09:00:00.000Z'); // 3 dias
    const res = await call('POST', { token: tokenFor(5) });
    assert.equal(res.status, 200);
    assert.equal(res.body.paused_until, '2026-12-25T09:00:00.000Z');
  });

  test('botão com GREATEST: pausa menor ou vazia vira 24 h a partir de agora', async () => {
    pausas.set(5, '2026-12-22T10:00:00.000Z');
    assert.equal((await call('POST', { token: tokenFor(5) })).body.paused_until, '2026-12-23T09:00:00.000Z');
    assert.equal((await call('POST', { token: tokenFor(6) })).body.paused_until, '2026-12-23T09:00:00.000Z');
  });

  test('retomar usa só o id do token, mesmo com outro id no corpo', async () => {
    const res = await call('DELETE', { token: tokenFor(5), body: { user_id: 6 } });
    assert.equal(res.status, 200);
    assert.equal(res.body.paused, false);
    assert.deepEqual(routeUpdates, [{ kind: 'resume', params: [5] }]);
  });
});
