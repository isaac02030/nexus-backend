// N1, correções achadas pelo Argos na reconferência do PR 106 (22/12).
// Banco simulado (nunca banco real).
//   (a) Pela regra, nenhum aviso depois do registro de hoje (o site promete
//       «se você ainda não tiver registrado»).
//   (b) Conta antiga com horário escolhido e fuso entra no modo da regra no
//       agendador, sem gravar nada no banco; o horário antigo vira só a
//       âncora do 1.º aviso.
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const webpush = require('web-push');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { isPauseReadSql, noPauseRows } = require('./helpers/reminder-pause-db');

const pushes = [];
const inserts = [];
const writes = [];
let checkinRows = [];
let currentMission = null;
let lastUserId = null;

const normalize = (sql) => String(sql).replace(/\s+/g, ' ').trim();

function handleQuery(sql, params = []) {
  const text = normalize(sql);
  if (isPauseReadSql(text)) return noPauseRows();
  if (/^(UPDATE|DELETE|ALTER)\b/i.test(text)) { writes.push(text); return { rows: [], rowCount: 0 }; }
  if (/^CREATE TABLE IF NOT EXISTS notification_log/i.test(text)) return { rows: [], rowCount: 0 };
  if (/FROM missions m/i.test(text)) return { rows: currentMission ? [currentMission] : [] };
  if (/FROM checkins/i.test(text) && /day_number IN/i.test(text)) return { rows: checkinRows };
  if (/last_login_at/i.test(text)) return { rows: [{ ultima: null }] };
  if (/is_difficult = true/i.test(text)) return { rows: [] };
  if (/^SELECT created_at FROM checkins/i.test(text)) return { rows: [] };
  if (/FROM notification_log/i.test(text)) return { rows: [] };
  if (/FROM push_subscriptions/i.test(text)) {
    lastUserId = params[0];
    return { rows: [{ endpoint: 'https://push.example.test/sub', p256dh: 'k', auth: 'a' }] };
  }
  if (/^INSERT INTO notification_log/i.test(text)) {
    inserts.push({ userId: params[0], kind: params[2], sentOn: params[3] || null });
    return { rows: [], rowCount: 1 };
  }
  throw new Error(`SQL inesperada no teste: ${text}`);
}

// Dia 1 = domingo 01/11/2026 em São Paulo. 13:05 UTC de 07/11 = 10:05 de
// sábado, Dia 7, em São Paulo; 13:05 em Lisboa.
const AGORA = new Date('2026-11-07T13:05:00.000Z');
const HOJE_SP = '2026-11-07';

function mission(overrides) {
  return {
    id: 10, title: 'parar de fumar', mode: 'solo',
    started_at: new Date('2026-11-01T15:00:00.000Z'), duration_days: 30,
    mission_weekdays: null, direction: 'mais', commitment_window: null,
    user_id: 1, partner_id: null,
    user_reminder_time: '10:00', user_timezone: 'America/Sao_Paulo',
    partner_reminder_time: null, partner_timezone: null,
    user_reminders_on: true, partner_reminders_on: true,
    ...overrides
  };
}

function checkin(userId, dayNumber, createdAt = AGORA) {
  return { user_id: userId, day_number: dayNumber, created_at: new Date(createdAt.getTime() - 60 * 60 * 1000), logged_late: false };
}

const pushesFor = (id) => pushes.filter((p) => p.userId === id);

let runReminderSweep;

describe('N1: correções do agendador (22/12)', { concurrency: 1 }, () => {
  before(() => {
    mock.method(Pool.prototype, 'query', withAuthDb(handleQuery));
    mock.method(webpush, 'sendNotification', async (_s, payload) => { pushes.push({ userId: lastUserId, ...JSON.parse(payload) }); });
    ({ runReminderSweep } = require('../routes/notifications'));
  });

  after(() => {
    require('../routes/notifications').stopReminderScheduler();
    mock.restoreAll();
  });

  beforeEach(() => {
    pushes.length = 0;
    inserts.length = 0;
    writes.length = 0;
    checkinRows = [];
    currentMission = mission();
  });

  // ---------- (a) já registrou hoje ----------
  test('(a) controle: sem registro hoje, o aviso pela regra sai', async () => {
    await runReminderSweep(AGORA);
    assert.equal(pushesFor(1).length, 1);
    assert.deepEqual(inserts, [{ userId: 1, kind: 'main', sentOn: HOJE_SP }]);
  });

  test('(a) negado: já registrou o dia de hoje, nenhum aviso nem marca de envio', async () => {
    checkinRows = [checkin(1, 7)];
    await runReminderSweep(AGORA);
    assert.deepEqual(pushes, []);
    assert.deepEqual(inserts, []);
  });

  test('(a) dia difícil registrado hoje também cala (é um registro)', async () => {
    checkinRows = [{ ...checkin(1, 7), is_difficult: true }];
    await runReminderSweep(AGORA);
    assert.deepEqual(pushes, []);
  });

  test('(a) «registrar ontem» feito hoje não conta como hoje: o aviso sai', async () => {
    checkinRows = [{ ...checkin(1, 6), logged_late: true }];
    await runReminderSweep(AGORA);
    assert.equal(pushesFor(1).length, 1);
  });

  test('(a) dupla: quem registrou não recebe, a outra pessoa recebe', async () => {
    currentMission = mission({
      mode: 'duo', partner_id: 2, partner_reminder_time: '13:00', partner_timezone: 'Europe/Lisbon'
    });
    checkinRows = [checkin(1, 7)];
    await runReminderSweep(AGORA);
    assert.equal(pushesFor(1).length, 0);
    assert.equal(pushesFor(2).length, 1);
  });

  // ---------- (b) conta antiga com horário escolhido ----------
  test('(b) horário antigo + fuso: modo da regra, texto neutro sem o título da missão', async () => {
    await runReminderSweep(AGORA);
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].title, 'Um lembrete do Nexus.');
    assert.doesNotMatch(JSON.stringify(pushes[0]), /fumar|dia 7|registo/i);
    assert.equal(inserts[0].kind, 'main', 'o horário antigo vira a âncora do 1.º aviso');
  });

  test('(b) negado: horário antigo de noite (23:00) não sai mais às 23:05 (silêncio 22h-8h)', async () => {
    currentMission = mission({ user_reminder_time: '23:00' });
    await runReminderSweep(new Date('2026-11-08T02:05:00.000Z')); // 23:05 em São Paulo
    assert.deepEqual(pushes, []);
    assert.deepEqual(inserts, []);
  });

  test('(b) negado: com aviso já registrado hoje, o horário antigo também não fura a regra', async () => {
    checkinRows = [checkin(1, 7)];
    await runReminderSweep(AGORA);
    assert.deepEqual(pushes, []);
  });

  test('(b) horário sem fuso continua inválido: nada sai (como antes)', async () => {
    currentMission = mission({ user_timezone: null });
    await runReminderSweep(AGORA);
    assert.deepEqual(pushes, []);
  });

  test('(b) sem lembretes = sim, nada sai (a migração para a regra não liga ninguém)', async () => {
    currentMission = mission({ user_reminders_on: false });
    await runReminderSweep(AGORA);
    assert.deepEqual(pushes, []);
  });

  test('(b) o agendador não grava nada em users (sem migração de dados)', async () => {
    await runReminderSweep(AGORA);
    assert.deepEqual(writes, []);
  });
});
