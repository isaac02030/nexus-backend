// Frase do lembrete do meio-dia quando ontem ficou sem registro (Parte 2, 17/12).
// Calma, sem culpa, e com o prazo do dia. Até a Parte 3 ir ao ar, a frase é a
// de "Hoje ainda dá."; depois passa a "Fez? Registre até as 12h.".
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const { describe, test, mock, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

let buildReminderCopy;
describe('frase do lembrete de ontem sem registro', { concurrency: 1 }, () => {
  before(() => {
    mock.method(Pool.prototype, 'query', withAuthDb(async () => ({ rows: [] })));
    buildReminderCopy = require('../routes/notifications').buildReminderCopy;
  });
  after(() => {
    mock.restoreAll();
  });

  test('a frase é calma e com o prazo do dia', () => {
    const copia = buildReminderCopy('midday_recovery', { title: 'Ler' }, 5);
    assert.equal(copia.title, 'Ontem ficou sem registro. Hoje ainda dá.');
    assert.doesNotMatch(copia.title, /falhou/i);
    assert.match(copia.body, /Ler/);
  });

  test('não muda as outras frases', () => {
    assert.equal(buildReminderCopy('main', { title: 'Ler' }, 5).title, 'Hora do teu lembrete.');
    assert.notEqual(buildReminderCopy('midday_nudge', { title: 'Ler' }, 5).title, 'Ontem ficou sem registro. Hoje ainda dá.');
  });
});
