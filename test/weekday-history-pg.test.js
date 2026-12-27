// Dias da missão com histórico (migração 032) no Postgres DE VERDADE, local e
// descartável: as mesmas respostas sem a 032, com ela vazia e com uma troca
// que ainda não começou a valer. Papel nexus_app.
// Depois, a rota que troca: corrida, dono, parceiro e trava presa.
// Pulado sem WEEKDAY_TEST_DATABASE_URL apontando para um banco LOCAL chamado
// nexus_weekday_test (o teste APAGA o esquema dele).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.WEEKDAY_TEST_DATABASE_URL || '';
const localTestDb = /\/nexus_weekday_test$/.test(dbUrl) && /@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const MIGRATION = path.join(repoRoot, 'migrations', '032_weekday_history.sql');
const ROLE = path.join(repoRoot, 'scripts', 'sql', 'papel-do-app.sql');
const psqlFile = (file) => execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
  '-c', 'SET client_min_messages TO warning', '-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });

test('Postgres: dias da missão antes e depois da 032', {
  skip: localTestDb ? false : 'Defina WEEKDAY_TEST_DATABASE_URL para um Postgres local descartável (nexus_weekday_test).',
  timeout: 60000
}, async (t) => {
  const { Client } = require('pg');
  const admin = new Client({ connectionString: dbUrl });
  await admin.connect();
  t.after(async () => { try { await admin.end(); } catch (_) { /* nada */ } });
  const q = async (sql, p) => (await admin.query(sql, p)).rows;
  await q('DROP SCHEMA IF EXISTS public CASCADE');
  await q('CREATE SCHEMA public');
  for (const f of fs.readdirSync(path.join(repoRoot, 'migrations')).filter((n) => n.endsWith('.sql') && n < '032').sort()) {
    psqlFile(path.join(repoRoot, 'migrations', f));
  }
  psqlFile(ROLE);

  const appUrl = new URL(dbUrl);
  appUrl.username = 'nexus_app';
  appUrl.password = '';
  process.env.DATABASE_URL = appUrl.toString();
  process.env.DATABASE_SSL = 'disable';
  process.env.JWT_SECRET = 'teste-apenas-local';
  process.env.NODE_ENV = 'test';
  const jwt = require('jsonwebtoken');
  const express = require('express');
  const { db } = require('../lib/db');
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });

  for (const id of [1, 2, 3]) {
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at, timezone)
             VALUES ($1, $2, $3, 'x', NOW(), 'Europe/Lisbon')`, [id, `falso${id}`, `falso${id}@exemplo.test`]);
  }
  // 1: Solo com dias livres. 2 e 3: par Rival, uma missão de cada.
  const missao = async (id, dono, mode, partner) => q(
    `INSERT INTO missions (id, user_id, partner_id, title, category, mode, status, started_at, ends_at, pair_started_at,
                           duration_days, mission_weekdays, area)
     VALUES ($1, $2, $3, 'Ler', 'mente', $4, 'active', NOW() - INTERVAL '10 days', NOW() + INTERVAL '20 days',
             CASE WHEN $3::int IS NULL THEN NULL ELSE NOW() - INTERVAL '10 days' END, 30, '{1,2,3,4,5}', 'mente')`,
    [id, dono, partner, mode]);
  await missao(1, 1, 'solo', null);
  await missao(2, 2, 'rival', 3);
  await missao(3, 3, 'rival', 2);
  await q(`INSERT INTO mission_matches (mission_a_id, mission_b_id, mode, started_at) VALUES (2, 3, 'rival', NOW() - INTERVAL '10 days')`);
  for (const id of [1, 2, 3]) {
    await q(`INSERT INTO checkins (mission_id, user_id, day_number, completed, created_at)
             SELECT $1, $1, d, true, NOW() - ((11 - d) * INTERVAL '1 day') FROM generate_series(1, 9) d`, [id]);
  }

  const app = express();
  app.use(express.json());
  app.use('/api/missions', require('../routes/missions'));
  app.use('/api/checkins', require('../routes/checkins'));
  app.use('/api/insights', require('../routes/insights'));
  const { runReminderSweep } = require('../routes/notifications');
  const { areaProgress } = require('../lib/community-participation');
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  async function ler(caminho, id) {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${caminho}`, {
      headers: { Authorization: 'Bearer ' + jwt.sign({ userId: id }, process.env.JWT_SECRET) }
    });
    assert.equal(r.status, 200, `${caminho} ${id}`);
    return r.json();
  }
  const erros = [];
  const original = console.error;
  console.error = (...a) => erros.push(a.join(' '));
  t.after(() => { console.error = original; });
  // Tudo que conta dias, sem o campo novo.
  async function retrato() {
    await runReminderSweep();
    assert.deepEqual(erros, []);
    const fotos = {
      sequencia: await ler('/api/checkins/1/streak', 1),
      placar: await ler('/api/checkins/2/score', 2),
      missoes: await ler('/api/missions', 1),
      painel: await ler('/api/insights/overview', 1),
      area: await areaProgress(1, 'mente')
    };
    return JSON.parse(JSON.stringify(fotos, (k, v) => (['weekday_history', 'generated_at'].includes(k) ? undefined : v)));
  }

  const antes = await retrato();
  assert.equal((await ler('/api/checkins/1/streak', 1)).weekday_history, null);

  psqlFile(MIGRATION);
  psqlFile(MIGRATION); // de novo, sem problema
  assert.deepEqual(await retrato(), antes, 'com a coluna vazia, tudo igual');
  psqlFile(ROLE);
  await assert.rejects(q(`UPDATE missions SET weekday_history = '{"from_day": 15}' WHERE id = 1`), { code: '23514' });

  // Troca que só vale depois de hoje (hoje é o Dia 11, ou 12 na virada).
  const historico = [{ from_day: 15, days: [3, 4, 5, 6, 7] }];
  await db.query('UPDATE missions SET weekday_history = $1::jsonb', [JSON.stringify(historico)]); // como nexus_app
  assert.deepEqual(await retrato(), antes, 'hoje e o passado não mudam');
  assert.deepEqual((await ler('/api/checkins/1/streak', 1)).weekday_history, historico);
  assert.deepEqual((await ler('/api/missions/1', 1)).weekday_history, historico);

  // ---------- a rota que troca ----------
  async function trocar(id, user, dias) {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/missions/${id}/weekdays`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId: user }, process.env.JWT_SECRET) },
      body: JSON.stringify({ mission_weekdays: dias })
    });
    return { status: r.status, body: await r.json() };
  }
  await q('UPDATE missions SET weekday_history = NULL');
  assert.equal((await trocar(2, 2, [2, 3, 4, 5, 6])).body.code, 'rival_no_change');
  assert.equal((await trocar(1, 2, [2, 3, 4, 5, 6])).status, 404);
  // Seis pedidos juntos: só um passa, e o que ficou é o dele.
  const opcoes = [[2, 3, 4, 5, 6], [3, 4, 5, 6, 7], [1, 3, 4, 5, 6], [1, 2, 4, 5, 6], [1, 2, 3, 5, 6], [1, 2, 3, 4, 6]];
  const juntos = await Promise.all(opcoes.map((dias) => trocar(1, 1, dias)));
  assert.deepEqual(juntos.map((r) => r.status).sort(), [200, 409, 409, 409, 409, 409]);
  const venceu = juntos.find((r) => r.status === 200).body;
  const [gravada] = await q('SELECT weekday_history, mission_weekdays FROM missions WHERE id = 1');
  assert.deepEqual(gravada.weekday_history, [{ from_day: venceu.from_day, days: opcoes[juntos.findIndex((r) => r.status === 200)] }]);
  assert.deepEqual(gravada.mission_weekdays, [1, 2, 3, 4, 5]);
  assert.equal(new Date(venceu.starts_on + 'T00:00:00Z').getUTCDay(), 1);
  assert.deepEqual(await retrato(), antes, 'depois da troca de verdade, hoje e o passado não mudam');
  // Trava presa por outra transação: 503 calmo depois de 3 s, nada gravado.
  await q(`INSERT INTO missions (id, user_id, partner_id, title, category, mode, status, started_at, ends_at, pair_started_at, duration_days, mission_weekdays)
           VALUES (4, 2, 3, 'Duo', 'corpo', 'parceiro', 'active', NOW(), NOW() + INTERVAL '30 days', NOW(), 30, '{1,3,5}')`);
  await q('BEGIN');
  await q('SELECT id FROM missions WHERE id = 4 FOR UPDATE');
  assert.equal((await trocar(4, 2, [2, 4, 6])).body.code, 'busy');
  await q('ROLLBACK');
  // Duo por convite: o parceiro não troca, vê os dias novos e tem um aviso.
  assert.equal((await trocar(4, 3, [2, 4, 6])).status, 404);
  assert.equal((await trocar(4, 2, [2, 4, 6])).status, 200);
  assert.deepEqual((await ler('/api/missions/4', 3)).weekday_history[0].days, [2, 4, 6]);
  assert.deepEqual(await q(`SELECT user_id, mission_id FROM notification_log WHERE kind = 'weekdays_change'`), [{ user_id: 3, mission_id: 4 }]);
  await q('DELETE FROM missions WHERE id = 4');

  // O SQL de volta que está no comentário da migração.
  const volta = fs.readFileSync(MIGRATION, 'utf8').split('\n').filter((l) => /^--   (BEGIN|SET|ALTER|DELETE|COMMIT)/.test(l)).map((l) => l.slice(5)).join('\n');
  await q(volta);
  assert.deepEqual(await retrato(), antes, 'sem a coluna de novo');
});
