// A janela de cada par na mesma missão (lib/pair-window.js), no Postgres real:
// quem denuncia e quem lê só alcança o tempo em que ERA o par.
// Pulado sem PAIR_WINDOW_TEST_DATABASE_URL apontando para um banco LOCAL e
// descartável (nexus_pair_window_test; o esquema é recriado).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.PAIR_WINDOW_TEST_DATABASE_URL || '';
const localTestDb = /\/nexus_pair_window_test$/.test(dbUrl) && /@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const psqlFile = (file) => execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
  '-c', 'SET client_min_messages TO warning', '-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });

test('Postgres: janela de cada par na mesma missão', {
  skip: localTestDb ? false : 'Defina PAIR_WINDOW_TEST_DATABASE_URL para um Postgres local descartável (nexus_pair_window_test).',
  timeout: 120000
}, async (t) => {
  const { Client } = require('pg');
  const admin = new Client({ connectionString: dbUrl });
  await admin.connect();
  t.after(async () => { try { await admin.end(); } catch (_) { /* nada */ } });
  const q = async (sql, p) => (await admin.query(sql, p)).rows;
  await q('DROP SCHEMA IF EXISTS public CASCADE');
  await q('CREATE SCHEMA public');
  const files = fs.readdirSync(path.join(repoRoot, 'migrations')).filter((n) => /^\d{3}_.*\.sql$/.test(n)).sort();
  for (const f of files) psqlFile(path.join(repoRoot, 'migrations', f));
  psqlFile(path.join(repoRoot, 'scripts', 'sql', 'papel-do-app.sql'));

  const appUrl = new URL(dbUrl);
  appUrl.username = 'nexus_app';
  appUrl.password = '';
  Object.assign(process.env, { DATABASE_URL: appUrl.toString(), DATABASE_SSL: 'disable', JWT_SECRET: 'teste-apenas-local', NODE_ENV: 'test' });
  const jwt = require('jsonwebtoken');
  const bcrypt = require('bcryptjs');
  const app = require('../server');
  const { db } = require('../lib/db');
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });

  const { endSameMissionDuo } = require('../lib/duo-exit');
  const { endLinkedMissionMatch } = require('../routes/missions');

  const hash = await bcrypt.hash('senha-de-teste', 4);
  let nextId = 5000;
  const person = async () => {
    nextId += 1;
    await q('INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES ($1, $2, $3, $4, NOW())',
      [nextId, `p${nextId}`, `p${nextId}@exemplo.test`, hash]);
    return nextId;
  };
  const mission = async (u) => (await q(`INSERT INTO missions (user_id, title, category, level, status, mode, duration_days, proof_mode, started_at, ends_at)
    VALUES ($1, 'Ler', 'estudo', 'iniciante', 'active', 'solo', 30, 'self_report', NOW(), NOW() + INTERVAL '30 days') RETURNING id`, [u]))[0].id;
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const call = async (method, p, user, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt.sign({ userId: user, pv: 0 }, process.env.JWT_SECRET)}` },
      body: method === 'GET' ? undefined : JSON.stringify(body || {})
    });
    return { status: r.status, body: await r.json() };
  };
  // Par novo na missão m do dono, por convite (duo ou rival) ou por match direto.
  // Devolve a missão em que a segunda pessoa fica.
  const pair = async (how, m, owner, who) => {
    if (how === 'match') {
      const other = await mission(who);
      await q('BEGIN');
      await q(`INSERT INTO mission_matches (mission_a_id, mission_b_id, mode) VALUES ($1, $2, 'rival')`, [m, other]);
      await q(`UPDATE missions SET mode = 'rival', pair_started_at = NOW(), partner_id = CASE WHEN id = $1 THEN $3::int ELSE $4::int END
               WHERE id IN ($1, $2)`, [m, other, who, owner]);
      await q('COMMIT');
      return other;
    }
    const invite = await call('POST', '/invites', owner, { mission_id: m, kind: how });
    assert.equal(invite.status, 201, JSON.stringify(invite.body));
    const r = await call('POST', '/invites/accept', who, { token: invite.body.token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.mission_id;
  };
  const end = async (m, who) => {
    const linked = (await q(`SELECT 1 FROM mission_matches WHERE status = 'active' AND $1 IN (mission_a_id, mission_b_id)`, [m]))[0];
    assert.equal(linked ? await endLinkedMissionMatch(m, who) : await endSameMissionDuo(m, who, { stay: true }), true);
  };
  const say = async (m, who, content) => {
    const r = await call('POST', '/messages', who, { mission_id: m, content });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.message.id;
  };
  const report = async (id, who) => {
    const r = await call('POST', `/messages/${id}/report`, who, { reason: 'ofensa' });
    if (r.status === 201) await q('DELETE FROM message_reports');
    else if (r.status === 404) assert.deepEqual(Object.keys(r.body), ['error']);
    return r.status;
  };
  const read = async (m, who) => ((await call('GET', `/messages/${m}`, who)).body.messages || []).map((x) => x.id);

  // ---------- A com B, depois A com C, na mesma missão: todas as misturas ----------
  const KINDS = ['duo', 'rival', 'match'];
  for (const first of KINDS) {
    for (const second of KINDS) {
      const name = `${first} depois ${second}`;
      const [A, B, C] = [await person(), await person(), await person()];
      const m = await mission(A);
      const mB = await pair(first, m, A, B);
      const aB = await say(m, A, 'A para B');
      const bA = await say(mB, B, 'B para A');
      await end(m, A);
      const mC = await pair(second, m, A, C);
      const aC = await say(m, A, 'A para C');
      const cA = await say(mC, C, 'C para A');
      // Denunciar: cada um só o seu tempo, nos dois sentidos.
      assert.deepEqual([await report(aB, B), await report(aC, C), await report(bA, A), await report(cA, A)], [201, 201, 201, 201], name);
      assert.deepEqual([await report(aC, B), await report(aB, C), await report(cA, B), await report(bA, C)], [404, 404, 404, 404], name);
      // Ler: só o par de hoje.
      for (const [mine, who] of [[m, A], [mC, C]]) assert.deepEqual(await read(mine, who), [aC, cA], `${name}: ler`);
      assert.deepEqual([await read(m, B), await read(mB, B)], [[], []], `${name}: B não lê mais`);
      if (second !== 'duo') assert.deepEqual(await read(m, C), [aC, cA], `${name}: C na missão de A`);
      // C exclui a conta: o começo do par com C continua marcando o fim do de B.
      assert.equal((await call('DELETE', '/users/me', C, { password: 'senha-de-teste' })).body.deleted, true);
      assert.deepEqual([await report(aB, B), await report(aC, B)], [201, 404], `${name}: depois de C sair do app`);
      assert.equal((await q('SELECT COUNT(*)::int n FROM mission_invites WHERE used_by = $1 OR created_by = $1', [C]))[0].n, 0);
    }
  }

  // ---------- B volta a ser par depois de C ----------
  for (const middle of KINDS) {
    const [A, B, C] = [await person(), await person(), await person()];
    const m = await mission(A);
    await pair('duo', m, A, B);
    const one = await say(m, A, 'primeira vez');
    await end(m, A);
    await pair(middle, m, A, C);
    const two = await say(m, A, 'com C');
    await end(m, A);
    await pair('duo', m, A, B);
    const three = await say(m, A, 'de volta');
    assert.deepEqual([await report(one, B), await report(two, B), await report(three, B)], [201, 404, 201], middle);
    assert.deepEqual([await report(one, C), await report(two, C), await report(three, C)], [404, 201, 404], middle);
    assert.deepEqual(await read(m, B), [three]);
  }

  // ---------- Horários iguais ----------
  {
    const [A, B, C, D] = [await person(), await person(), await person(), await person()];
    const m = await mission(A);
    await pair('duo', m, A, B);
    const msg = await say(m, A, 'na divisa');
    await end(m, A);
    await pair('duo', m, A, C);
    const at = (id, when) => q('UPDATE messages SET created_at = $2::timestamp WHERE id = $1', [id, when]);
    const used = (who, when) => q('UPDATE mission_invites SET used_at = $2::timestamp WHERE used_by = $1', [who, when]);
    await used(B, '2026-01-01 10:00:00');
    await used(C, '2026-01-01 11:00:00');
    await q(`UPDATE missions SET pair_started_at = '2026-01-01 11:00:00' WHERE id = $1`, [m]);
    for (const [when, b, c] of [['09:59:59.999999', 404, 404], ['10:00:00', 201, 404], ['10:59:59.999999', 201, 404], ['11:00:00', 404, 201]]) {
      await at(msg, `2026-01-01 ${when}`);
      assert.deepEqual([await report(msg, B), await report(msg, C)], [b, c], when);
      assert.deepEqual(await read(m, C), c === 201 ? [msg] : [], `${when}: ler e denunciar concordam`);
    }
    // Dois pares com o mesmo início: não se sabe de quem é, ninguém denuncia.
    await used(B, '2026-01-01 11:00:00');
    await at(msg, '2026-01-01 11:30:00');
    assert.deepEqual([await report(msg, B), await report(msg, C)], [404, 404]);
    // Sem início registrado: não.
    const old = await mission(A);
    await q(`UPDATE missions SET mode = 'parceiro', partner_id = $2, pair_started_at = NULL WHERE id = $1`, [old, D]);
    const lost = await say(old, A, 'sem início');
    assert.equal(await report(lost, D), 404);
    assert.deepEqual(await read(old, D), []);
    await q(`UPDATE missions SET pair_started_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [old]);
    assert.equal(await report(lost, D), 201);
  }

  // ---------- A missão muda de dono ----------
  for (const how of ['conta excluída', 'saiu do Duo']) {
    const [A, B, C] = [await person(), await person(), await person()];
    const m = await mission(A);
    await pair('duo', m, A, B);
    const bA = await say(m, B, 'B para A');
    if (how === 'conta excluída') assert.equal((await call('DELETE', '/users/me', A, { password: 'senha-de-teste' })).status, 200);
    else assert.equal(await endSameMissionDuo(m, A), true);
    assert.equal((await q('SELECT user_id FROM missions WHERE id = $1', [m]))[0].user_id, B);
    await pair('duo', m, B, C);
    const bC = await say(m, B, 'B para C');
    const cB = await say(m, C, 'C para B');
    assert.deepEqual([await report(bA, C), await report(bC, C), await report(cB, B)], [404, 201, 201], how);
    assert.deepEqual(await read(m, C), [bC, cB], how);
    if (how === 'saiu do Duo') assert.deepEqual([await report(bA, A), await report(bC, A), await report(cB, A)], [201, 404, 404], how);
  }
});
