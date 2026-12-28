// A conexão com o Postgres cai no meio de uma transação (Postgres DE VERDADE,
// local e descartável): o pedido responde erro, nada fica gravado pela metade,
// a conexão quebrada sai do Pool e o processo segue.
// Pulado sem CONNECTION_DROP_TEST_DATABASE_URL apontando para um banco LOCAL
// chamado nexus_connection_drop_test (o teste APAGA o esquema dele).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.CONNECTION_DROP_TEST_DATABASE_URL || '';
const localTestDb = /\/nexus_connection_drop_test$/.test(dbUrl) && /@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl);
const migrations = path.join(__dirname, '..', 'migrations');

test('Postgres: conexão derrubada no meio da transação', {
  skip: localTestDb ? false : 'Defina CONNECTION_DROP_TEST_DATABASE_URL para um Postgres local descartável (nexus_connection_drop_test).',
  timeout: 60000
}, async (t) => {
  const { Client } = require('pg');
  const admin = new Client({ connectionString: dbUrl });
  await admin.connect();
  t.after(() => admin.end());
  const q = async (sql, p) => (await admin.query(sql, p)).rows;
  await q('DROP SCHEMA IF EXISTS public CASCADE');
  await q('CREATE SCHEMA public');
  for (const f of fs.readdirSync(migrations).filter((n) => n.endsWith('.sql')).sort()) {
    execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
      '-c', 'SET client_min_messages TO warning', '-f', path.join(migrations, f)], { stdio: ['ignore', 'pipe', 'pipe'] });
  }

  process.env.DATABASE_URL = dbUrl;
  process.env.DATABASE_SSL = 'disable';
  process.env.JWT_SECRET = 'teste-apenas-local';
  process.env.NODE_ENV = 'test';
  const jwt = require('jsonwebtoken');
  const express = require('express');
  const { db } = require('../lib/db');
  t.after(() => db.end());

  await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at, timezone)
           VALUES (1, 'falso1', 'falso1@exemplo.test', 'x', NOW(), 'Europe/Lisbon')`);
  await q(`INSERT INTO missions (id, user_id, title, category, mode, status, started_at, ends_at, duration_days, mission_weekdays)
           VALUES (1, 1, 'Ler', 'mente', 'solo', 'active', NOW() - INTERVAL '3 days', NOW() + INTERVAL '27 days', 30, '{1,2,3,4,5}')`);

  const app = express();
  app.use(express.json());
  app.use('/api/missions', require('../routes/missions'));
  app.use('/api/checkins', require('../routes/checkins'));
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const pedir = async (caminho, corpo) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${caminho}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId: 1 }, process.env.JWT_SECRET) },
      body: JSON.stringify(corpo)
    });
    return { status: r.status, body: await r.json() };
  };

  const log = [];
  const original = console.error;
  console.error = (...a) => log.push(a.map((x) => (x instanceof Error ? x.stack : String(x))).join(' '));
  t.after(() => { console.error = original; });

  // Derruba a conexão que está à espera da trava da missão.
  async function derrubarEsperando(caminho, corpo) {
    await q('BEGIN');
    await q('SELECT id FROM missions WHERE id = 1 FOR UPDATE');
    const pedido = pedir(caminho, corpo);
    let presos = [];
    for (let i = 0; i < 500 && !presos.length; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      await q('SELECT pg_stat_clear_snapshot()'); // dentro da transação, a lista fica congelada
      presos = await q(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
                        WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`);
    }
    assert.equal(presos.length, 1);
    const r = await pedido;
    await q('ROLLBACK');
    return r;
  }

  for (const [caminho, corpo] of [
    ['/api/checkins', { mission_id: 1, note: 'frase privada' }],
    ['/api/missions/1/weekdays', { mission_weekdays: [2, 3, 4, 5, 6] }]
  ]) {
    const r = await derrubarEsperando(caminho, corpo);
    assert.ok([500, 503].includes(r.status), `${caminho}: ${r.status}`);
    assert.ok(r.body.error);
    assert.doesNotMatch(JSON.stringify(r.body), /terminat|57P01|administrator/i);
  }
  assert.deepEqual(await q('SELECT id FROM checkins'), []);
  assert.deepEqual(await q('SELECT weekday_history FROM missions'), [{ weekday_history: null }]);

  // Parada entre duas consultas da transação: o erro não chega por consulta.
  const client = await db.connect();
  await client.query('BEGIN');
  const { pid } = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0];
  const caiu = new Promise((r) => client.once('end', r));
  await q('SELECT pg_terminate_backend($1)', [pid]);
  await caiu;
  await assert.rejects(client.query('SELECT 1'));
  client.release();
  assert.equal(db.idleCount, db.totalCount, 'nenhuma conexão presa');
  const vivos = await Promise.all(Array.from({ length: db.options.max }, () => db.query('SELECT 1 AS ok')));
  assert.ok(vivos.every((r) => r.rows[0].ok === 1));

  // Três quedas, três avisos, sem dados de ninguém nem endereço.
  const texto = log.join('\n');
  assert.equal(log.filter((l) => l.startsWith('Uma conexão em uso')).length, 3, texto);
  assert.doesNotMatch(texto, /frase privada|exemplo\.test|127\.0\.0\.1|postgres(ql)?:\/\//);

  // O mesmo pedido, depois, funciona.
  assert.equal((await pedir('/api/missions/1/weekdays', { mission_weekdays: [2, 3, 4, 5, 6] })).status, 200);
});
