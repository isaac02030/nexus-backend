// Conta suspensa: nenhuma rota de escrita fica esquecida (sem banco).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.NODE_ENV = 'test';
const app = require('../server');
const { BLOCKED, BLOCKED_IN_PAIR, ALLOWED, writeRoutes } = require('./helpers/suspension-routes');
const { denySuspended, suspensionReference, suspendedBody } = require('../lib/suspension');

test('toda rota de escrita do app está numa das listas, uma vez só', () => {
  const classified = [...Object.keys(BLOCKED), ...Object.keys(BLOCKED_IN_PAIR), ...ALLOWED];
  assert.equal(new Set(classified).size, classified.length, 'rota repetida nas listas');
  assert.deepEqual(writeRoutes(app).sort(), classified.sort(),
    'rota nova ou renomeada: decida em test/helpers/suspension-routes.js se a conta suspensa pode usar');
});

test('uma rota nova esquecida seria achada', () => {
  const express = require('express');
  const other = express();
  const router = express.Router();
  router.post('/nova', () => {});
  other.use('/api/nova-area', router);
  assert.deepEqual(writeRoutes(other), ['POST /api/nova-area/nova']);
});

test('só denySuspended responde a recusa', () => {
  const root = path.join(__dirname, '..');
  for (const f of fs.readdirSync(path.join(root, 'routes'))) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'routes', f), 'utf8'), /account_suspended|SUSPENDED_CODE/, f);
  }
});

const reply = () => ({ status(s) { this.code = s; return this; }, json(b) { this.body = b; return this; } });

test('denySuspended: desfaz a transação antes de responder; erro de banco sobe', async () => {
  const req = { user: { userId: 7 }, suspended: false };
  const steps = [];
  const client = { release() {}, async query(sql) { steps.push(sql); return { rows: [{ suspended: true }] }; } };
  const res = reply();
  assert.equal(await denySuspended(req, res, client), true);
  assert.equal(steps.at(-1), 'ROLLBACK');
  assert.equal(res.code, 403);
  assert.equal(await denySuspended(req, reply()), false);
  await assert.rejects(denySuspended(req, reply(), { query: async () => { throw new Error('banco fora'); } }));
});

test('código da suspensão: estável, diferente por conta e com o segredo do servidor', () => {
  const a = suspensionReference(7);
  assert.match(a, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
  assert.equal(suspensionReference('7'), a);
  assert.notEqual(suspensionReference(8), a);
  process.env.JWT_SECRET = 'outro-segredo';
  assert.notEqual(suspensionReference(7), a);
  process.env.JWT_SECRET = 'teste-apenas-local';
  assert.ok(suspendedBody(7).error.includes(a));
});
