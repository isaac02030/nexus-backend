// Excluir a conta do DONO, em cada combinação de par, no Postgres DE VERDADE
// (local e descartável). Os pares nascem e acabam pelas rotas do app.
// - Duo por convite: a missão passa a quem fica, também quando ela já teve um
//   par encerrado em mission_matches (Rival ou Duo antigo).
// - Par por mission_matches, ativo ou com resto antigo: o outro já tem a
//   missão dele e não recebe uma segunda (PR 26).
// Em todas, nada de quem saiu fica no banco.
// Pulado sem DELETION_PAIRS_TEST_DATABASE_URL apontando para um banco LOCAL
// chamado nexus_deletion_pairs_test (o teste APAGA o esquema dele).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.DELETION_PAIRS_TEST_DATABASE_URL || '';
const localTestDb = /nexus_deletion_pairs_test/.test(dbUrl)
  && /localhost|127\.0\.0\.1|\/var\/run\/postgresql|host=\//.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const psqlFile = (file) => execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
  '-c', 'SET client_min_messages TO warning', '-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });

test('Postgres: excluir a conta do dono, por combinação de par', {
  skip: localTestDb ? false : 'Defina DELETION_PAIRS_TEST_DATABASE_URL para um Postgres local descartável (nexus_deletion_pairs_test).',
  timeout: 90000
}, async (t) => {
  const { Client } = require('pg');
  const admin = new Client({ connectionString: dbUrl });
  await admin.connect();
  t.after(async () => { try { await admin.end(); } catch (_) { /* nada */ } });
  const q = async (sql, p) => (await admin.query(sql, p)).rows;
  await q('DROP SCHEMA IF EXISTS public CASCADE');
  await q('CREATE SCHEMA public');
  for (const f of fs.readdirSync(path.join(repoRoot, 'migrations')).filter((n) => /^\d{3}_.*\.sql$/.test(n)).sort()) {
    psqlFile(path.join(repoRoot, 'migrations', f));
  }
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
  const { TRANSFERRED_MISSION_TITLE } = require('../lib/account-deletion');
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });
  const app = express();
  app.use(express.json());
  for (const r of ['users', 'missions', 'checkins', 'messages', 'invites']) app.use(`/api/${r}`, require(`../routes/${r}`));
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  async function call(method, p, user, body) {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, {
      method,
      headers: { Authorization: `Bearer ${jwt.sign({ userId: user }, process.env.JWT_SECRET)}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: r.status, body: await r.json() };
  }
  const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };

  const senha = ['senha', 'de', 'teste', '1'].join('-');
  const hash = await require('bcryptjs').hash(senha, 4);
  let id = 10; // a conta 1 é a de administração, que não se exclui por aqui
  async function pessoa(nome) {
    id += 1;
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES ($1, $2, $3, $4, NOW())`,
      [id, `${nome}${id}`, `${nome}${id}@exemplo.test`, hash]);
    return id;
  }
  // Missão Solo com todos os textos marcados com o nome de quem é.
  async function missao(user, nome) {
    const [m] = await q(`INSERT INTO missions (user_id, title, category, description, daily_minimum, commitment_window, why_it_matters,
         fallback_plan, study_focus, study_current_stage, study_target_outcome, subject, context, urge_plan, user_contact, mode, status, started_at, ends_at)
       SELECT $1::int, x, 'habito', x, x, x, x, x, x, x, x, x, x, x, x, 'solo', 'active', NOW() - INTERVAL '3 days', NOW() + INTERVAL '27 days'
       FROM (SELECT $2::text AS x) t
       RETURNING id`, [user, `texto-${nome}`]);
    await q("INSERT INTO checkins (mission_id, user_id, day_number, completed, note) VALUES ($1, $2, 1, TRUE, $3)", [m.id, user, `texto-${nome}`]);
    await q("INSERT INTO assistant_contexts (user_id, mission_id, summary, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL '20 days')", [user, m.id, `texto-${nome}`]);
    return m.id;
  }
  async function convidar(kind, dono, missionId, outro, body = {}) {
    const { token } = ok(await call('POST', '/api/invites', dono, { mission_id: missionId, kind }), 201);
    return ok(await call('POST', '/api/invites/accept', outro, { token, ...body })).mission_id;
  }
  const linha = async (m) => (await q('SELECT * FROM missions WHERE id = $1', [m]))[0];
  const missoesDe = async (u) => (await q('SELECT id FROM missions WHERE user_id = $1 ORDER BY id', [u])).map((x) => x.id);

  // Uma cena: dono com a missão m; ex e a missão dele; fica = quem está no Duo.
  async function cena({ antigo = null, duo = null } = {}) {
    const c = { dono: await pessoa('dono'), ex: await pessoa('ex'), novo: await pessoa('novo') };
    c.m = await missao(c.dono, 'dono');
    c.daEx = await missao(c.ex, 'ex');
    if (antigo) {
      await convidar('rival', c.dono, c.m, c.ex, { mission_id: c.daEx });
      ok(await call('POST', '/api/messages', c.dono, { mission_id: c.m, content: 'texto-dono' }), 201);
      ok(await call('POST', '/api/messages', c.ex, { mission_id: c.m, content: 'conversa-antiga-do-ex' }), 201);
      if (antigo === 'encerrado') ok(await call('POST', `/api/missions/${c.m}/continue-solo`, c.dono, {}));
    }
    if (duo) {
      c.fica = c[duo];
      assert.equal(await convidar('duo', c.dono, c.m, c.fica), c.m);
      await q("INSERT INTO checkins (mission_id, user_id, day_number, completed, note) VALUES ($1, $2, 1, TRUE, 'texto-fica')", [c.m, c.fica]);
      ok(await call('POST', '/api/messages', c.fica, { mission_id: c.m, content: 'texto-fica' }), 201);
      await q("UPDATE missions SET partner_contact = 'texto-fica' WHERE id = $1", [c.m]);
    }
    return c;
  }
  const excluir = (u, password = senha) => call('DELETE', '/api/users/me', u, { password });

  async function nadaDe(c) {
    for (const { t: tabela } of await q("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")) {
      const linhas = JSON.stringify(await q(`SELECT * FROM ${tabela} WHERE to_jsonb(${tabela})::text LIKE '%texto-dono%'`));
      assert.equal(linhas, '[]', tabela);
    }
    assert.deepEqual(await missoesDe(c.dono), []);
    assert.equal((await q('SELECT 1 FROM missions WHERE partner_id = $1', [c.dono])).length, 0);
    assert.equal((await q('SELECT 1 FROM checkins WHERE user_id = $1', [c.dono])).length, 0);
  }
  async function passou(c) {
    const m = await linha(c.m);
    assert.ok(m, 'a missão de quem fica foi apagada');
    assert.deepEqual([m.user_id, m.partner_id, m.mode, m.status, m.title, m.user_contact, m.partner_contact],
      [c.fica, null, 'solo', 'active', TRANSFERRED_MISSION_TITLE, 'texto-fica', null]);
    for (const campo of ['description', 'daily_minimum', 'commitment_window', 'why_it_matters', 'fallback_plan', 'study_focus',
      'study_current_stage', 'study_target_outcome', 'subject', 'context', 'urge_plan']) assert.equal(m[campo], null, campo);
    assert.deepEqual(await q('SELECT user_id, note FROM checkins WHERE mission_id = $1', [c.m]), [{ user_id: c.fica, note: 'texto-fica' }]);
    assert.equal((await q("SELECT 1 FROM messages WHERE mission_id = $1 AND content = 'texto-fica'", [c.m])).length, 1);
    // A conversa do par antigo não aparece para quem fica.
    for (const p of [`/api/messages/${c.m}`, `/api/checkins/${c.m}`, `/api/missions/${c.m}`]) {
      assert.ok(!JSON.stringify(await call('GET', p, c.fica)).includes('conversa-antiga'), p);
    }
    // Quem fica continua: abre a missão e registra o dia.
    ok(await call('GET', `/api/missions/${c.m}`, c.fica));
    ok(await call('POST', '/api/checkins', c.fica, { mission_id: c.m }), 201);
    await nadaDe(c);
  }
  // A missão do ex segue dele, inteira.
  async function exIntacto(c, antes) {
    const m = await linha(c.daEx);
    assert.deepEqual([m.user_id, m.partner_id, m.mode, m.title, m.context, m.commitment_window], [c.ex, null, 'solo', 'texto-ex', 'texto-ex', 'texto-ex']);
    if (antes) assert.deepEqual(m, antes);
  }

  await t.test('Duo que nunca teve outro par: passa a quem fica', async () => {
    const c = await cena({ duo: 'novo' });
    ok(await excluir(c.dono));
    await passou(c);
    assert.deepEqual(await missoesDe(c.novo), [c.m]);
  });

  await t.test('Duo com par antigo encerrado: passa a quem fica; o ex não recebe nem perde nada', async () => {
    const c = await cena({ antigo: 'encerrado', duo: 'novo' });
    const antes = await linha(c.daEx);
    const senhaErrada = ['outra', 'senha'].join('-');
    assert.equal((await excluir(c.dono, senhaErrada)).status, 403);
    assert.equal((await linha(c.m)).user_id, c.dono);
    ok(await excluir(c.dono));
    await passou(c);
    assert.deepEqual(await missoesDe(c.ex), [c.daEx]);
    await exIntacto(c, antes);
    assert.equal((await call('GET', `/api/missions/${c.m}`, c.ex)).status, 404);
    // Quem ficou também exclui a conta: a missão sai, a do ex não.
    ok(await excluir(c.novo));
    assert.equal(await linha(c.m), undefined);
    await exIntacto(c, antes);
  });

  await t.test('Duo com a MESMA pessoa do par antigo: ela entrou nesta missão e fica com ela', async () => {
    const c = await cena({ antigo: 'encerrado', duo: 'ex' });
    ok(await excluir(c.dono));
    await passou(c);
    assert.deepEqual(await missoesDe(c.ex), [c.m, c.daEx]);
  });

  await t.test('negado: Rival ativo: a missão sai inteira e o outro não recebe uma segunda', async () => {
    const c = await cena({ antigo: 'ativo' });
    ok(await excluir(c.dono));
    assert.equal(await linha(c.m), undefined);
    assert.deepEqual(await missoesDe(c.ex), [c.daEx]);
    await exIntacto(c);
    await nadaDe(c);
  });

  await t.test('negado: Rival ativo depois de um par encerrado com outra pessoa: também não passa', async () => {
    const c = await cena({ antigo: 'encerrado' });
    const doNovo = await missao(c.novo, 'novo');
    await convidar('rival', c.dono, c.m, c.novo, { mission_id: doNovo });
    ok(await excluir(c.dono));
    assert.equal(await linha(c.m), undefined);
    assert.deepEqual([await missoesDe(c.novo), await missoesDe(c.ex)], [[doNovo], [c.daEx]]);
    await nadaDe(c);
  });

  await t.test('negado: par automático de Duo (mission_matches) ativo, mesmo com um fim gravado por engano: cada um com a sua', async () => {
    for (const fim of ['NULL', "NOW() - INTERVAL '1 day'"]) {
      const c = await cena();
      await q(`INSERT INTO mission_matches (mission_a_id, mission_b_id, mode, started_at, ended_at) VALUES ($1, $2, 'parceiro', NOW(), ${fim})`, [c.daEx, c.m]);
      await q("UPDATE missions SET mode = 'parceiro', partner_id = $2, pair_started_at = NOW() WHERE id = $1", [c.m, c.ex]);
      await q("UPDATE missions SET mode = 'parceiro', partner_id = $2, pair_started_at = NOW() WHERE id = $1", [c.daEx, c.dono]);
      ok(await excluir(c.dono));
      assert.equal(await linha(c.m), undefined);
      assert.deepEqual(await missoesDe(c.ex), [c.daEx]);
      await exIntacto(c);
      await nadaDe(c);
    }
  });

  await t.test('negado: resto antigo de par encerrado (partner_id que ninguém limpou): não passa', async () => {
    for (const inicio of [null, "NOW() - INTERVAL '2 days'"]) {
      const c = await cena();
      await q(`INSERT INTO mission_matches (mission_a_id, mission_b_id, mode, status, started_at, ended_at)
               VALUES ($1, $2, 'parceiro', 'ended', NOW() - INTERVAL '2 days', NOW() - INTERVAL '1 day')`, [c.m, c.daEx]);
      await q(`UPDATE missions SET mode = 'parceiro', partner_id = $2, pair_started_at = ${inicio} WHERE id = $1`, [c.m, c.ex]);
      ok(await excluir(c.dono));
      assert.equal(await linha(c.m), undefined);
      assert.deepEqual(await missoesDe(c.ex), [c.daEx]);
      await nadaDe(c);
    }
  });

  await t.test('Duo antigo sem início gravado e com outra pessoa: o par encerrado não impede', async () => {
    const c = await cena({ antigo: 'encerrado', duo: 'novo' });
    await q('UPDATE missions SET pair_started_at = NULL WHERE id = $1', [c.m]);
    ok(await excluir(c.dono));
    await passou(c);
  });

  await t.test('sai o parceiro de um Duo com par antigo: a missão fica com o dono, sem a descrição do par', async () => {
    const c = await cena({ antigo: 'encerrado', duo: 'novo' });
    ok(await excluir(c.novo));
    const m = await linha(c.m);
    assert.deepEqual([m.user_id, m.partner_id, m.mode, m.title, m.commitment_window, m.partner_contact, m.context],
      [c.dono, null, 'solo', 'texto-dono', 'texto-dono', null, null]);
    assert.equal((await q('SELECT 1 FROM assistant_contexts WHERE mission_id = $1', [c.m])).length, 0);
    assert.equal((await q("SELECT 1 FROM checkins WHERE note = 'texto-fica' AND mission_id = $1", [c.m])).length, 0);
  });
});
