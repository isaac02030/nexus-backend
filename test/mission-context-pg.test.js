// Contexto da missão apagado no fim da missão, num Postgres DE VERDADE,
// local e descartável (decisão de 01/12, privacidade da IA com o Claude).
// Pulado sem MISSION_CONTEXT_TEST_DATABASE_URL apontando para um banco local
// chamado nexus_mission_context_test (o teste APAGA o esquema dele).
// Rotas reais: check-in do último dia, sair da missão, PATCH do contexto.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.MISSION_CONTEXT_TEST_DATABASE_URL || '';
const localTestDb = /nexus_mission_context_test/.test(dbUrl)
  && /localhost|127\.0\.0\.1|\/var\/run\/postgresql|host=\//.test(dbUrl);
const repoRoot = path.join(__dirname, '..');

function psqlFile(file) {
  execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
    '-c', 'SET client_min_messages TO warning', '-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });
}

test('contexto da missão: sai no fim, fica na ativa, limpeza pega o resto', {
  skip: localTestDb ? false : 'Defina MISSION_CONTEXT_TEST_DATABASE_URL para um Postgres local descartável (nexus_mission_context_test).',
  timeout: 60000
}, async (t) => {
  const { Client } = require('pg');
  const admin = new Client({ connectionString: dbUrl });
  await admin.connect();
  t.after(async () => { try { await admin.end(); } catch (_) { /* nada */ } });

  await admin.query('DROP SCHEMA IF EXISTS public CASCADE');
  await admin.query('CREATE SCHEMA public');
  const migrations = fs.readdirSync(path.join(repoRoot, 'migrations')).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort();
  for (const f of migrations) psqlFile(path.join(repoRoot, 'migrations', f));
  psqlFile(path.join(repoRoot, 'scripts', 'sql', 'papel-do-app.sql'));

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
  const { sweepMissionContexts } = require('../lib/mission-context-cleanup');
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });

  const app = express();
  app.use(express.json());
  app.use('/api/checkins', require('../routes/checkins'));
  app.use('/api/missions', require('../routes/missions'));
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = (id) => jwt.sign({ userId: id }, process.env.JWT_SECRET);
  async function call(method, p, user, body) {
    const r = await fetch(base + p, {
      method,
      headers: { Authorization: `Bearer ${token(user)}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: r.status, body: await r.json() };
  }

  const q = (sql, p) => admin.query(sql, p);
  for (const [id, name] of [[1, 'alfa'], [2, 'beta'], [3, 'gama']]) {
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at, reminder_time, timezone)
             VALUES ($1, $2, $3, 'x', NOW(), '08:00', 'Europe/Lisbon')`, [id, name, `${name}@exemplo.test`]);
  }
  // started_at: dias atrás (meio-dia de Lisboa, longe da virada do dia).
  const mission = (id, owner, daysAgo, x = {}) => q(
    `INSERT INTO missions (id, user_id, title, category, daily_minimum, proof_mode, mode, status,
       started_at, ends_at, duration_days, context)
     VALUES ($1, $2, $3, 'habito', '10 minutos', 'self_report', 'solo', $4,
       (date_trunc('day', NOW() AT TIME ZONE 'Europe/Lisbon') + INTERVAL '12 hours' - make_interval(days => $5)),
       $6, 30, $7)`,
    [id, owner, `titulo-${id}`, x.status || 'active', daysAgo, x.endsAt || null, x.context === undefined ? `contexto-${id}` : x.context]);
  const summary = (uid, mid) => q(
    `INSERT INTO assistant_contexts (user_id, mission_id, summary, expires_at) VALUES ($1, $2, 'resumo', NOW() + INTERVAL '10 days')`,
    [uid, mid]);
  const ctx = async (id) => (await q('SELECT context FROM missions WHERE id = $1', [id])).rows[0].context;
  const summaries = async (id) => Number((await q('SELECT COUNT(*) FROM assistant_contexts WHERE mission_id = $1', [id])).rows[0].count);

  // 10: Dia 30 hoje (dias 1-29 feitos). 11: ativa no Dia 5. 12: solo para sair.
  // 13: de outra pessoa (gama). 14: ativa vencida há 40 dias. 15: ativa vencida há 10 dias.
  // 16: concluída antes desta mudança, ainda com contexto.
  await mission(10, 1, 29);
  await mission(11, 1, 4);
  await mission(12, 2, 2);
  await mission(13, 3, 2);
  await mission(14, 3, 70, { endsAt: new Date(Date.now() - 40 * 86400000) });
  await mission(15, 3, 40, { endsAt: new Date(Date.now() - 10 * 86400000) });
  await mission(16, 3, 60, { status: 'completed' });
  for (let d = 1; d <= 29; d += 1) {
    await q('INSERT INTO checkins (mission_id, user_id, day_number, completed) VALUES (10, 1, $1, true)', [d]);
  }
  for (const [u, m] of [[1, 10], [1, 11], [2, 12], [3, 13], [3, 14], [3, 15], [3, 16]]) await summary(u, m);

  // 1. Check-in do Dia 30: missão concluída; contexto e resumo saem.
  const ck = await call('POST', '/api/checkins', 1, { mission_id: 10, note: 'feito' });
  assert.equal(ck.status, 201, JSON.stringify(ck.body));
  assert.equal(ck.body.day, 30);
  assert.equal((await q('SELECT status FROM missions WHERE id = 10')).rows[0].status, 'completed');
  assert.equal(await ctx(10), null);
  assert.equal(await summaries(10), 0);
  // Negado: a outra missão ATIVA da mesma pessoa não perde nada.
  assert.equal(await ctx(11), 'contexto-11');
  assert.equal(await summaries(11), 1);

  // 2. Check-in comum (não é o último dia): nada sai.
  const ck11 = await call('POST', '/api/checkins', 1, { mission_id: 11 });
  assert.equal(ck11.status, 201);
  assert.equal(await ctx(11), 'contexto-11');

  // 3. Negado: outra pessoa não sai da missão de beta nem apaga o contexto.
  const alheia = await call('POST', '/api/missions/12/abandon', 3, {});
  assert.equal(alheia.status, 404);
  assert.equal(await ctx(12), 'contexto-12');
  // Sair da missão solo: abandoned, contexto e resumo saem.
  const sair = await call('POST', '/api/missions/12/abandon', 2, {});
  assert.equal(sair.status, 200);
  assert.equal((await q('SELECT status FROM missions WHERE id = 12')).rows[0].status, 'abandoned');
  assert.equal(await ctx(12), null);
  assert.equal(await summaries(12), 0);

  // 4. PATCH: terminada recusa contexto novo (409); vazio apaga; outra pessoa 404.
  const novo = await call('PATCH', '/api/missions/12/context', 2, { context: 'de novo' });
  assert.equal(novo.status, 409);
  assert.equal(novo.body.code, 'mission_ended');
  assert.equal(await ctx(12), null);
  assert.equal((await call('PATCH', '/api/missions/13/context', 1, { context: 'intruso' })).status, 404);
  assert.equal(await ctx(13), 'contexto-13');
  const vazio = await call('PATCH', '/api/missions/13/context', 3, { context: '' });
  assert.equal(vazio.status, 200);
  assert.equal(await ctx(13), null);
  const ativo = await call('PATCH', '/api/missions/13/context', 3, { context: 'voltei' });
  assert.equal(ativo.status, 200);
  assert.equal(await ctx(13), 'voltei');

  // 5. Limpeza periódica: concluída antiga e ativa vencida há >30 dias saem;
  // ativa vencida há 10 dias e ativas no prazo ficam; resumo vencido sai.
  await q(`UPDATE assistant_contexts SET expires_at = NOW() - INTERVAL '1 minute' WHERE mission_id = 13`);
  const r = await sweepMissionContexts(db);
  assert.equal(await ctx(16), null);
  assert.equal(await summaries(16), 0);
  assert.equal(await ctx(14), null);
  assert.equal(await summaries(14), 0);
  assert.equal(await ctx(15), 'contexto-15');
  assert.equal(await summaries(15), 1);
  assert.equal(await ctx(11), 'contexto-11');
  assert.equal(await ctx(13), 'voltei');
  assert.equal(await summaries(13), 0, 'resumo vencido sai');
  assert.equal(await summaries(11), 1);
  assert.deepEqual(r, { missions: 2, summaries: 3 });

  // 6. Apagar a conta: o ON DELETE CASCADE leva o resumo junto com a missão.
  await q('DELETE FROM missions WHERE id = 11');
  assert.equal(await summaries(11), 0);

  // 7. Duo antigo (partner_id na mesma missão), decisão de 01/12, item 2.
  // 20: alfa dona, beta parceira; beta sai. 21: gama dona, beta parceira;
  // beta apaga a conta. 22: Rival de alfa com gama (cada um tem a sua).
  await mission(20, 1, 3);
  await mission(21, 3, 3);
  await mission(22, 1, 3);
  await q("UPDATE missions SET partner_id = 2, mode = 'parceiro' WHERE id IN (20, 21)");
  await q("UPDATE missions SET partner_id = 3, mode = 'rival' WHERE id = 22");
  for (const [u, m] of [[1, 20], [2, 20], [3, 21], [2, 21], [1, 22]]) await summary(u, m);
  // Negado: quem não participa não tira ninguém.
  assert.equal((await call('POST', '/api/missions/20/abandon', 3, {})).status, 404);
  assert.equal(await ctx(20), 'contexto-20');
  const saiu = await call('POST', '/api/missions/20/abandon', 2, {});
  assert.equal(saiu.status, 200);
  const m20 = (await q('SELECT status, user_id, partner_id FROM missions WHERE id = 20')).rows[0];
  assert.deepEqual(m20, { status: 'active', user_id: 1, partner_id: null });
  assert.equal(await ctx(20), null);
  assert.equal(await summaries(20), 0);

  const { deleteAccountData } = require('../lib/account-deletion');
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await deleteAccountData(client, 2);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  const m21 = (await q('SELECT status, user_id, partner_id FROM missions WHERE id = 21')).rows[0];
  assert.deepEqual(m21, { status: 'active', user_id: 3, partner_id: null });
  assert.equal(await ctx(21), null);
  assert.equal(await summaries(21), 0);
  // Negado: o Rival (missão própria de alfa) não é tocado pela saída de ninguém.
  assert.equal(await ctx(22), 'contexto-22');
  assert.equal(await summaries(22), 1);
});
