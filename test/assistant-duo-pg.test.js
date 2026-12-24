// Grande Irmão do Duo num Postgres DE VERDADE, local e descartável, com a
// migração 023 aplicada (pedido do Argos no PR 75).
// Pulado sem DUO_ASSISTANT_TEST_DATABASE_URL apontando para um banco local
// chamado nexus_duo_assistant_test (o teste APAGA o esquema dele).
// Rotas reais (convite, Duo, sair, bloquear) com o usuário nexus_app; a IA é
// um cliente falso. Prova: INSERT…SELECT com parâmetros (tipos), DELETE…USING
// das limpezas, CHECK da resposta longa e o fim da missão pelo ends_at.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.DUO_ASSISTANT_TEST_DATABASE_URL || '';
const localTestDb = /nexus_duo_assistant_test/.test(dbUrl)
  && /localhost|127\.0\.0\.1|\/var\/run\/postgresql|host=\//.test(dbUrl);
const repoRoot = path.join(__dirname, '..');

function psqlFile(file) {
  execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
    '-c', 'SET client_min_messages TO warning', '-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });
}

test('Grande Irmão do Duo no Postgres: aceite, notas, limpezas e fim pelo ends_at', {
  skip: localTestDb ? false : 'Defina DUO_ASSISTANT_TEST_DATABASE_URL para um Postgres local descartável (nexus_duo_assistant_test).',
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
  // A 023 pode rodar de novo sem erro.
  psqlFile(path.join(repoRoot, 'migrations', '023_duo_assistant_notes.sql'));
  psqlFile(path.join(repoRoot, 'scripts', 'sql', 'papel-do-app.sql'));

  const appUrl = new URL(dbUrl);
  appUrl.username = 'nexus_app';
  appUrl.password = '';
  process.env.DATABASE_URL = appUrl.toString();
  process.env.DATABASE_SSL = 'disable';
  process.env.JWT_SECRET = 'teste-apenas-local';
  process.env.NODE_ENV = 'test';
  process.env.MATCHING_ENABLED = 'false';
  const originalKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'chave-falsa-de-teste';
  t.after(() => {
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
  });

  const jwt = require('jsonwebtoken');
  const express = require('express');
  const { db } = require('../lib/db');
  const assistant = require('../routes/assistant');
  const { sweepMissionContexts, clearEndedMissionContext } = require('../lib/mission-context-cleanup');
  const { deleteAccountData } = require('../lib/account-deletion');
  const { stopReminderScheduler } = require('../routes/notifications');
  t.after(async () => { stopReminderScheduler(); try { await db.end(); } catch (_) { /* nada */ } });

  let answer = 'Leia 20 minutos hoje.';
  assistant.setAiClientForTests({
    messages: { create: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: answer }] }) }
  });
  t.after(() => assistant.setAiClientForTests(null));
  assistant.usage.resetForTests();

  const app = express();
  app.use(express.json());
  app.use('/api/invites', require('../routes/invites'));
  app.use('/api/assistant/duo', require('../routes/assistant-duo'));
  app.use('/api/missions', require('../routes/missions'));
  app.use('/api/messages', require('../routes/messages'));
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(method, p, user, body) {
    const r = await fetch(base + p, {
      method,
      headers: { Authorization: `Bearer ${jwt.sign({ userId: user }, process.env.JWT_SECRET)}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: r.status, body: await r.json() };
  }

  const q = (sql, p) => admin.query(sql, p);
  for (const id of [1, 2, 3, 4, 5, 6]) {
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at)
             VALUES ($1, $2, $3, 'x', NOW())`, [id, `pessoa${id}`, `pessoa${id}@exemplo.test`]);
  }
  const counts = async (missionId) => (await q(
    `SELECT (SELECT COUNT(*) FROM duo_assistant_notes WHERE mission_id = $1)::int AS notes,
            (SELECT COUNT(*) FROM duo_assistant_consents WHERE mission_id = $1)::int AS consents`, [missionId]
  )).rows[0];
  async function duo(owner, partner) {
    const m = (await q(
      `INSERT INTO missions (user_id, title, category, status, mode, duration_days, daily_minimum, started_at, ends_at)
       VALUES ($1, 'Estudar inglês todos os dias', 'aprendizagem', 'active', 'solo', 30, '20 minutos', NOW(), NOW() + INTERVAL '30 days')
       RETURNING id`, [owner]
    )).rows[0].id;
    const inv = await call('POST', '/api/invites', owner, { mission_id: m, kind: 'duo' });
    assert.equal((await call('POST', '/api/invites/accept', partner, { token: inv.body.token })).status, 200);
    return m;
  }
  const consent = (u, m) => call('POST', `/api/assistant/duo/${m}/consent`, u, { consent: true });
  const ask = (u, m, question) => call('POST', `/api/assistant/duo/${m}/ask`, u, { question });

  // 1. Aceite (INSERT…SELECT com parâmetros) e upsert.
  const A = await duo(1, 2);
  assert.equal((await ask(1, A, 'sem aceite?')).body.code, 'duo_consent_required');
  assert.equal((await consent(1, A)).status, 200);
  assert.equal((await consent(2, A)).status, 200);
  assert.equal((await consent(2, A)).status, 200, 'aceitar de novo atualiza');
  assert.deepEqual(await counts(A), { notes: 0, consents: 2 });

  // 2. Pergunta gravada (INSERT…SELECT com $2::int, $3::text, $4::text).
  const first = await ask(1, A, 'como divido os 20 minutos?');
  assert.equal(first.body.saved, true, JSON.stringify(first.body));
  assert.equal(first.body.note.question, 'como divido os 20 minutos?');
  assert.equal((await ask(2, A, 'e no fim de semana?')).body.saved, true);
  const list = await call('GET', `/api/assistant/duo/${A}/notes`, 2);
  assert.deepEqual(list.body.notes.map((n) => [n.question, n.mine]), [['e no fim de semana?', true], ['como divido os 20 minutos?', false]]);
  assert.equal((await call('GET', `/api/assistant/duo/${A}/notes`, 3)).status, 404);

  // 3. Crise: nada no banco.
  assert.equal((await ask(1, A, 'hoje eu quero me matar')).body.crisis, true);
  assert.equal((await q(`SELECT COUNT(*)::int AS c FROM duo_assistant_notes WHERE question LIKE '%matar%'`)).rows[0].c, 0);

  // 4. Resposta longa demais para a nota (CHECK de 12000): código próprio.
  answer = 'a'.repeat(12001);
  const long = await ask(1, A, 'resposta enorme?');
  assert.equal(long.body.saved, false);
  assert.equal(long.body.code, 'duo_note_save_failed');
  answer = 'Leia 20 minutos hoje.';
  assert.deepEqual(await counts(A), { notes: 2, consents: 2 });

  // 5. Paginação com cursor ($3::bigint).
  for (let i = 0; i < 20; i += 1) {
    await q(`INSERT INTO duo_assistant_notes (mission_id, pair_started_at, author_id, question, answer)
             SELECT id, pair_started_at, 1, 'extra ' || $2, 'r' FROM missions WHERE id = $1`, [A, i]);
  }
  const p1 = await call('GET', `/api/assistant/duo/${A}/notes`, 1);
  const p2 = await call('GET', `/api/assistant/duo/${A}/notes?before=${p1.body.next_before}`, 1);
  assert.equal(p1.body.notes.length, 20);
  assert.equal(p2.body.notes.length, 2);
  assert.equal(p2.body.next_before, null);

  // 6. Rotina com o par ativo e prazo no futuro: nada sai.
  await sweepMissionContexts(db);
  assert.deepEqual(await counts(A), { notes: 22, consents: 2 });

  // 7. Sair do Duo (lib/duo-exit.js): tudo some para os dois.
  assert.equal((await call('POST', `/api/missions/${A}/abandon`, 2)).status, 200);
  assert.deepEqual(await counts(A), { notes: 0, consents: 0 });
  assert.equal((await call('GET', `/api/assistant/duo/${A}/notes`, 2)).status, 404);

  // 8. Bloquear (Duo na mesma missão).
  const B = await duo(3, 4);
  await consent(4, B);
  await ask(4, B, 'antes do bloqueio');
  assert.deepEqual(await counts(B), { notes: 1, consents: 1 });
  assert.equal((await call('POST', `/api/messages/${B}/block`, 3)).status, 200);
  assert.deepEqual(await counts(B), { notes: 0, consents: 0 });

  // 9. Fim pelo ends_at, com status ainda 'active': não pergunta, e a rotina apaga já.
  const C = await duo(5, 6);
  await consent(5, C);
  await ask(5, C, 'antes do prazo');
  const D = await duo(1, 3);
  await consent(1, D);
  await ask(1, D, 'outro duo no prazo');
  await q(`UPDATE missions SET ends_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [C]);
  const late = await ask(5, C, 'depois do prazo');
  assert.equal(late.status, 409);
  assert.equal(late.body.code, 'duo_inactive');
  assert.equal((await consent(6, C)).status, 409);
  await sweepMissionContexts(db);
  assert.deepEqual(await counts(C), { notes: 0, consents: 0 });
  assert.deepEqual(await counts(D), { notes: 1, consents: 1 }, 'o Duo no prazo fica');

  // 10. Fim da missão (DELETE…USING com status final).
  await q(`UPDATE missions SET status = 'completed' WHERE id = $1`, [D]);
  await clearEndedMissionContext(db, { missionId: D, userId: 1 });
  assert.deepEqual(await counts(D), { notes: 0, consents: 0 });

  // 11. Apagar a conta: notas e aceites do par saem, a missão passa ao outro.
  const E = await duo(2, 4);
  await consent(2, E);
  await consent(4, E);
  await ask(2, E, 'da pessoa 2');
  await ask(4, E, 'da pessoa 4');
  assert.deepEqual(await counts(E), { notes: 2, consents: 2 });
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await deleteAccountData(client, 2);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  assert.deepEqual(await counts(E), { notes: 0, consents: 0 });
  const after = (await q('SELECT user_id, partner_id, mode FROM missions WHERE id = $1', [E])).rows[0];
  assert.deepEqual(after, { user_id: 4, partner_id: null, mode: 'solo' });
});
