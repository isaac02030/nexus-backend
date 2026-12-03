// Missão nova sem proof_mode nasce text_note. O banco não muda:
// o DEFAULT da coluna continua self_report e não há migração nova.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { DEFAULT_PROOF_MODE } = require('../lib/mission-proof');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';
process.env.MATCHING_ENABLED = 'false';

const missionsRouter = require('../routes/missions');

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

const state = { inserts: [], sql: [] };
function handle(sql, params = []) {
  const text = normalize(sql);
  state.sql.push(text);
  if (/^INSERT INTO missions/i.test(text)) {
    state.inserts.push({ text, params });
    return { rows: [{ id: 70, user_id: params[0], title: params[1], status: 'waiting', proof_mode: params[10] }] };
  }
  if (/^UPDATE missions SET status = 'active', started_at = \$1/i.test(text)) {
    return { rows: [{ id: 70, user_id: 1, status: 'active', proof_mode: state.inserts[0].params[10], started_at: params[0], ends_at: params[1] }] };
  }
  if (/ALTER|CREATE |DROP /i.test(text)) throw new Error(`SQL de esquema no teste: ${text}`);
  return { rows: [] };
}

const app = express();
app.use(express.json());
app.use('/api/missions', missionsRouter);
let server;
let baseUrl;

async function create(body) {
  const response = await fetch(`${baseUrl}/api/missions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${jwt.sign({ userId: 1 }, process.env.JWT_SECRET)}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  const raw = await response.text();
  return { status: response.status, body: raw ? JSON.parse(raw) : {} };
}

const BASE = {
  title: 'Ler uma página',
  category: 'aprendizagem',
  daily_minimum: 'Uma página'
};

describe('prova padrão da missão nova', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({
      query: async (sql, params) => handle(sql, params),
      release() {}
    }));
    await new Promise((resolve) => {
      server = http.createServer(app).listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    state.inserts = [];
    state.sql = [];
  });

  test('sem proof_mode, a missão nova grava text_note', async () => {
    const res = await create(BASE);
    assert.equal(res.status, 201);
    assert.equal(DEFAULT_PROOF_MODE, 'text_note');
    assert.equal(state.inserts[0].params[10], 'text_note');
    assert.equal(res.body.mission.proof_mode, 'text_note');
    assert.equal(state.sql.some((sql) => /ALTER|CREATE |DROP /i.test(sql)), false);
  });

  test('self_report explícito continua self_report', async () => {
    const res = await create({ ...BASE, proof_mode: 'self_report' });
    assert.equal(res.status, 201);
    assert.equal(state.inserts[0].params[10], 'self_report');
    assert.equal(res.body.mission.proof_mode, 'self_report');
  });

  test('o DEFAULT do banco continua self_report e não há migração nova', () => {
    const root = path.join(__dirname, '..');
    const initial = fs.readFileSync(path.join(root, 'migrations', '001_initial_schema.sql'), 'utf8');
    const align = fs.readFileSync(path.join(root, 'migrations', '020_align_production.sql'), 'utf8');
    assert.match(initial, /proof_mode VARCHAR\(40\) DEFAULT 'self_report'/);
    assert.match(align, /ALTER TABLE missions ALTER COLUMN proof_mode SET DEFAULT 'self_report'/);
    const files = fs.readdirSync(path.join(root, 'migrations')).filter((name) => name.endsWith('.sql'));
    assert.equal(files.some((name) => name.startsWith('022')), false);
  });
});
