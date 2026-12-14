// Limpeza de 180 dias das opiniões no agendador horário (14/12): a Política
// promete apagar, então a rotina tem de correr também de hora em hora, junto
// da limpeza do contexto das missões. Banco simulado.
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

const state = { queries: [], falharFeedback: false };
function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}
function handle(sql, params = []) {
  const texto = normalize(sql);
  state.queries.push({ texto, params });
  if (/^DELETE FROM feedback WHERE created_at/i.test(texto)) {
    if (state.falharFeedback) throw Object.assign(new Error('sem tabela'), { code: '42P01' });
    return { rows: [], rowCount: 2 };
  }
  return { rows: [], rowCount: 0 };
}

let notifications;
describe('limpeza de 180 dias no agendador', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(console, 'error', () => {});
    notifications = require('../routes/notifications');
  });
  after(async () => {
    mock.restoreAll();
  });
  beforeEach(() => {
    state.queries = [];
    state.falharFeedback = false;
  });

  test('a rotina horária apaga as opiniões com mais de 180 dias', async () => {
    await notifications.runMissionContextSweep();
    const limpeza = state.queries.find((q) => /^DELETE FROM feedback WHERE created_at/i.test(q.texto));
    assert.ok(limpeza, 'a limpeza das opiniões não correu no agendador');
    assert.match(limpeza.texto, /make_interval\(days => \$1\)/);
    assert.equal(limpeza.params[0], 180);
  });

  test('sem a tabela (migração ausente) não rebenta o agendador', async () => {
    state.falharFeedback = true;
    await notifications.runMissionContextSweep();
    assert.ok(state.queries.some((q) => /^DELETE FROM feedback/i.test(q.texto)));
  });
});
