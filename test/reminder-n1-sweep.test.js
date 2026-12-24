// N1 (21/12): o sweep pela regra. Casos negados: sem opt-in (fica antes,
// nos testes do sweep), dia difícil de hoje, teto de 3 por pessoa/dia,
// missão de parar 1/dia, silêncio 22h-8h e a volta uma vez só.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const webpush = require('web-push');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const state = { dificilHoje: false, totalHoje: 0, jaVoltou: false, ultimaAtividade: null };
const enviados = [];

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function handle(sql, params = []) {
  const texto = normalize(sql);
  if (/FROM push_subscriptions/i.test(texto)) return { rows: [{ endpoint: 'https://push.example.test/sub', p256dh: 'x', auth: 'y' }] };
  if (/is_difficult = true/i.test(texto)) return { rows: state.dificilHoje ? [{ '?column?': 1 }] : [] };
  if (/last_login_at/i.test(texto) && /GREATEST/i.test(texto)) return { rows: [{ ultima: state.ultimaAtividade }] };
  if (/^SELECT COUNT\(\*\)::int AS n FROM notification_log/i.test(texto)) return { rows: [{ n: state.totalHoje }] };
  if (/kind = 'volta'/i.test(texto)) return { rows: state.jaVoltou ? [{ '?column?': 1 }] : [] };
  if (/^SELECT created_at FROM checkins/i.test(texto)) return { rows: [] };
  if (/^SELECT kind FROM notification_log/i.test(texto)) return { rows: [] };
  if (/^INSERT INTO notification_log/i.test(texto)) return { rows: [], rowCount: 1 };
  return { rows: [], rowCount: 0 };
}

let notifications;
describe('sweep pela regra', { concurrency: 1 }, () => {
  before(() => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(webpush, 'sendNotification', async (sub, payload) => { enviados.push(JSON.parse(payload)); });
    notifications = require('../routes/notifications');
  });
  after(() => {
    mock.restoreAll();
  });
  beforeEach(() => {
    enviados.length = 0;
    state.dificilHoje = false;
    state.totalHoje = 0;
    state.jaVoltou = false;
    state.ultimaAtividade = null;
  });

  const participante = { id: 5, reminderTime: null, timezone: 'Europe/Lisbon' };
  const missao = { id: 7, direction: 'mais', commitment_window: '' };

  test('negado: já registrou o dia de hoje, nenhum aviso (22/12)', async () => {
    await notifications.deliverRuleReminders(participante, missao, new Date('2026-12-21T09:05:00Z'), 'Europe/Lisbon', new Set([5]));
    assert.equal(enviados.length, 0);
  });

  test('o registro de outra pessoa não cala este aviso', async () => {
    await notifications.deliverRuleReminders(participante, missao, new Date('2026-12-21T09:05:00Z'), 'Europe/Lisbon', new Set([6]));
    assert.equal(enviados.length, 1);
  });

  test('às 9h, envia o aviso neutro uma vez', async () => {
    await notifications.deliverRuleReminders(participante, missao, new Date('2026-12-21T09:05:00Z'), 'Europe/Lisbon');
    assert.equal(enviados.length, 1);
    assert.doesNotMatch(JSON.stringify(enviados[0]), /saúde|cigarro|missão|dias/i);
    // Textos finais da Lanterna (22/12).
    assert.deepEqual([enviados[0].title, enviados[0].body], ['Lembrete do Nexus', 'Hoje ainda sem registro. Quando puder.']);
    assert.doesNotMatch(JSON.stringify(enviados[0]), /!|culpa|prova|conta contra|padr[aã]o/i);
  });

  test('«quando e onde» só move o aviso do dono; o do parceiro sai às 9h', async () => {
    const comJanela = { id: 9, user_id: 5, partner_id: 6, direction: 'menos', commitment_window: 'às 16:00, no café' };
    const parceiro = { ...participante, id: 6 };
    const as = async (quem, hora) => {
      enviados.length = 0;
      await notifications.deliverRuleReminders(quem, comJanela, new Date(`2026-12-21T${hora}:05Z`), 'Europe/Lisbon');
      return enviados.length;
    };
    assert.deepEqual([await as(participante, '16:05'), await as(participante, '09:05')], [1, 0]);
    assert.deepEqual([await as(parceiro, '16:05'), await as(parceiro, '09:05')], [0, 1]);
  });

  test('caso negado: silêncio às 22h ou depois', async () => {
    await notifications.deliverRuleReminders(participante, missao, new Date('2026-12-21T22:10:00Z'), 'Europe/Lisbon');
    assert.equal(enviados.length, 0);
  });

  test('caso negado: dia difícil de hoje não recebe aviso', async () => {
    state.dificilHoje = true;
    await notifications.deliverRuleReminders(participante, missao, new Date('2026-12-21T09:05:00Z'), 'Europe/Lisbon');
    assert.equal(enviados.length, 0);
  });

  test('caso negado: teto de 3 por pessoa e dia', async () => {
    state.totalHoje = 3;
    await notifications.deliverRuleReminders(participante, missao, new Date('2026-12-21T09:05:00Z'), 'Europe/Lisbon');
    assert.equal(enviados.length, 0);
  });

  test('caso negado: missão de parar com 1 já enviado hoje', async () => {
    state.totalHoje = 1;
    await notifications.deliverRuleReminders(participante, { id: 8, direction: 'menos' }, new Date('2026-12-21T09:05:00Z'), 'Europe/Lisbon');
    assert.equal(enviados.length, 0);
  });

  test('7 dias sem abrir: uma volta, e nunca outra', async () => {
    state.ultimaAtividade = '2026-12-13T09:00:00Z';
    await notifications.deliverRuleReminders(participante, missao, new Date('2026-12-21T09:05:00Z'), 'Europe/Lisbon');
    assert.equal(enviados.length, 1);
    assert.deepEqual([enviados[0].title, enviados[0].body], ['O Nexus continua aqui.', 'Se quiser voltar, é só abrir. Não vamos insistir.']);
    enviados.length = 0;
    state.jaVoltou = true;
    await notifications.deliverRuleReminders(participante, missao, new Date('2026-12-21T09:05:00Z'), 'Europe/Lisbon');
    assert.equal(enviados.length, 0);
  });
});
