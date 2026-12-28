// Cada pessoa registra na própria missão, no SERVIDOR DE VERDADE (server.js)
// com Postgres local e descartável. Nos pares de duas missões, só na sua; na
// missão de uma linha só (Duo por convite, Rival antigo), os dois.
// Pulado sem OWN_CHECKIN_TEST_DATABASE_URL apontando para um banco LOCAL
// chamado nexus_own_checkin_test (o teste APAGA o esquema dele). Só dados
// falsos; sem chave de IA nem de push, nada sai da máquina.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const dbUrl = process.env.OWN_CHECKIN_TEST_DATABASE_URL || '';
const localTestDb = /nexus_own_checkin_test/.test(dbUrl)
  && /localhost|127\.0\.0\.1|\/var\/run\/postgresql|host=\//.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const SECRET = 'so-para-teste-local-0123456789abcdef';
const NAO_ENCONTRADA = { error: 'Missão não encontrada.' };
// Um fuso em que agora são 3h da manhã: a janela de registrar ontem está aberta.
const deslocamento = ((3 - new Date().getUTCHours() + 36) % 24) - 12;
const MANHA = deslocamento === 0 ? 'Etc/GMT' : `Etc/GMT${deslocamento > 0 ? '-' : '+'}${Math.abs(deslocamento)}`;

test('Postgres: cada pessoa registra na própria missão', {
  skip: localTestDb ? false : 'Defina OWN_CHECKIN_TEST_DATABASE_URL para um Postgres local descartável (nexus_own_checkin_test).',
  timeout: 90000
}, async (t) => {
  const { Client } = require('pg');
  const jwt = require('jsonwebtoken');
  const admin = new Client({ connectionString: dbUrl });
  await admin.connect();
  t.after(() => admin.end());
  const q = async (sql, p) => (await admin.query(sql, p)).rows;
  await q('DROP SCHEMA IF EXISTS public CASCADE');
  await q('CREATE SCHEMA public');
  for (const f of fs.readdirSync(path.join(repoRoot, 'migrations')).filter((n) => /^\d{3}_.*\.sql$/.test(n)).sort()) {
    execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q', '-c', 'SET client_min_messages TO warning',
      '-f', path.join(repoRoot, 'migrations', f)], { stdio: ['ignore', 'pipe', 'pipe'] });
  }
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const server = spawn(process.execPath, ['server.js'], {
    cwd: repoRoot,
    stdio: 'ignore',
    env: { PATH: process.env.PATH, PORT: String(port), DATABASE_URL: dbUrl, DATABASE_SSL: 'disable', JWT_SECRET: SECRET, NODE_ENV: 'test', MATCHING_ENABLED: 'true' }
  });
  t.after(() => new Promise((resolve) => {
    if (server.exitCode !== null) return resolve();
    server.once('exit', resolve);
    server.kill('SIGTERM');
  }));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i += 1) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch (_) { /* ainda a subir */ }
    if (i > 100) throw new Error('o servidor não subiu');
    await new Promise((r) => setTimeout(r, 100));
  }
  async function call(method, p, user, body) {
    const r = await fetch(base + p, {
      method,
      headers: { ...(user ? { Authorization: `Bearer ${jwt.sign({ userId: user }, SECRET)}` } : {}), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: r.status, body: await r.json() };
  }

  let ultimo = 0;
  async function pessoa() {
    ultimo += 1;
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at, timezone) VALUES ($1, $2, $3, 'x', NOW(), $4)`,
      [ultimo, `falso${ultimo}`, `falso${ultimo}@exemplo.test`, MANHA]);
    return ultimo;
  }
  async function criar(user, mode = 'solo', extra = {}) {
    const r = await call('POST', '/api/missions', user, { title: 'Meu app', category: 'habito', proof_mode: 'self_report', mode, ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.mission.id;
  }
  async function convidar(kind, dono, missao, convidado, propria) {
    const { token } = (await call('POST', '/api/invites', dono, { mission_id: missao, kind })).body;
    const aceite = await call('POST', '/api/invites/accept', convidado, { token, ...(propria ? { mission_id: propria } : {}) });
    assert.equal(aceite.status, 200, JSON.stringify(aceite.body));
    return aceite.body.mission_id;
  }
  // Os três jeitos de haver um par de duas missões.
  async function parDeDuas(jeito, extra = {}) {
    const [a, b] = [await pessoa(), await pessoa()];
    const mode = { 'Rival por convite': 'solo', 'Rival por busca': 'rival', 'Duo por busca': 'parceiro' }[jeito];
    const ma = await criar(a, mode, extra);
    const mb = await criar(b, mode, extra);
    if (mode === 'solo') await convidar('rival', a, ma, b, mb);
    assert.equal((await q("SELECT COUNT(*)::int AS n FROM mission_matches WHERE status = 'active' AND $1 IN (mission_a_id, mission_b_id)", [ma]))[0].n, 1);
    return { a, b, ma, mb };
  }
  const noDia = (id, dia) => q(`UPDATE missions SET started_at = NOW() - $2::int * INTERVAL '1 day' WHERE id = $1`, [id, dia - 1]);
  const missao = async (id) => (await q('SELECT status, user_score, partner_score FROM missions WHERE id = $1', [id]))[0];
  const registros = async (id) => (await q('SELECT user_id FROM checkins WHERE mission_id = $1 ORDER BY user_id', [id])).map((r) => r.user_id);
  const moedas = async (u) => (await q('SELECT COUNT(*)::int AS n FROM coin_ledger WHERE user_id = $1', [u]))[0].n;
  const TIPOS = [{}, { difficult: true, minimum_done: true }, { for_day: 'yesterday' }];

  for (const jeito of ['Rival por convite', 'Rival por busca', 'Duo por busca']) {
    await t.test(`${jeito}: cada um na sua, em qualquer tipo de registro`, async () => {
      for (const tipo of TIPOS) {
        const { a, b, ma, mb } = await parDeDuas(jeito);
        await noDia(ma, 30);
        await noDia(mb, 5);
        const antes = await missao(ma);
        const r = await call('POST', '/api/checkins', b, { mission_id: ma, ...tipo });
        assert.equal(r.status, 404, JSON.stringify([tipo, r.body]));
        assert.deepEqual(r.body, NAO_ENCONTRADA);
        assert.deepEqual(await registros(ma), []);
        assert.deepEqual(await missao(ma), antes);
        assert.equal(await moedas(b), 0);
        assert.equal((await call('GET', '/api/communities/merit/me', a)).body.missions, 0);
        // Na própria, tudo como sempre.
        const proprio = await call('POST', '/api/checkins', b, { mission_id: mb, ...tipo });
        assert.equal(proprio.status, 201, JSON.stringify(proprio.body));
        assert.deepEqual(await registros(mb), [b]);
        assert.equal((await missao(mb)).user_score, 1);
        assert.equal(await moedas(b), 1);
      }
    });
  }

  await t.test('cada missão conclui no seu último dia', async () => {
    const { a, b, ma, mb } = await parDeDuas('Rival por convite');
    await noDia(ma, 30);
    assert.equal((await call('POST', '/api/checkins', a, { mission_id: ma })).status, 201);
    assert.equal((await missao(ma)).status, 'completed');
    assert.equal((await missao(mb)).status, 'active');
    assert.equal((await call('GET', '/api/communities/merit/me', a)).body.missions, 1);
    assert.equal((await call('GET', '/api/communities/merit/me', b)).body.missions, 0);
  });

  await t.test('negado: fora da própria missão, a resposta é sempre a mesma', async () => {
    const hoje = ((new Date(Date.now() + deslocamento * 3600000).getUTCDay() + 6) % 7) + 1;
    const semHoje = [1, 2, 3, 4, 5, 6, 7].filter((d) => d !== hoje);
    const vistas = new Set();
    const alvos = [];
    for (const extra of [{}, { proof_mode: 'text_note' }, { proof_mode: 'study_note' }, { mission_weekdays: semHoje }]) {
      const { b, ma } = await parDeDuas('Rival por convite', extra);
      alvos.push([b, ma]);
    }
    const terminada = await parDeDuas('Rival por convite');
    await q("UPDATE missions SET status = 'completed' WHERE id = $1", [terminada.ma]);
    alvos.push([terminada.b, terminada.ma], [await pessoa(), terminada.mb], [await pessoa(), 2147483647]);
    for (const [quem, id] of alvos) {
      for (const pedido of [...TIPOS, { note: 'x' }, { note: 'uma frase comum do dia' }, { note: 'x'.repeat(300) }, { difficult: true }, { relapse: true }]) {
        const r = await call('POST', '/api/checkins', quem, { mission_id: id, ...pedido });
        vistas.add(JSON.stringify([r.status, r.body]));
      }
    }
    assert.deepEqual([...vistas], [JSON.stringify([404, NAO_ENCONTRADA])]);
  });

  await t.test('uma missão só (Duo por convite e Rival antigo): os dois registram', async () => {
    for (const mode of ['parceiro', 'rival']) {
      for (const tipo of TIPOS) {
        const [a, b] = [await pessoa(), await pessoa()];
        const id = await criar(a);
        if (mode === 'parceiro') await convidar('duo', a, id, b);
        else await q("UPDATE missions SET mode = 'rival', partner_id = $2, pair_started_at = NOW() WHERE id = $1", [id, b]);
        await noDia(id, 5);
        for (const quem of [a, b]) {
          const r = await call('POST', '/api/checkins', quem, { mission_id: id, ...tipo });
          assert.equal(r.status, 201, JSON.stringify([mode, tipo, r.body]));
        }
        assert.deepEqual(await registros(id), [a, b]);
        assert.deepEqual(await missao(id), { status: 'active', user_score: 1, partner_score: 1 });
      }
    }
  });

  await t.test('par de duas missões que acabou, depois Duo com a mesma pessoa na mesma missão: os dois registram', async () => {
    const { a, b, ma, mb } = await parDeDuas('Rival por convite');
    assert.equal((await call('POST', `/api/missions/${ma}/continue-solo`, a, {})).status, 200);
    assert.equal((await call('POST', '/api/checkins', b, { mission_id: ma })).status, 404);
    await convidar('duo', a, ma, b);
    for (const quem of [a, b]) assert.equal((await call('POST', '/api/checkins', quem, { mission_id: ma })).status, 201);
    assert.deepEqual(await registros(ma), [a, b]);
    assert.equal((await call('POST', '/api/checkins', b, { mission_id: mb })).status, 201);
  });

  await t.test('as outras escritas: cada um pela própria missão', async () => {
    const { a, b, ma, mb } = await parDeDuas('Rival por convite');
    // Um valor em cada campo, para comparar antes e depois.
    await q("UPDATE missions SET context = 'c', commitment_window = 'j', urge_plan = 'p' WHERE id = ANY($1::int[])", [[ma, mb]]);
    await q("UPDATE missions SET status = 'completed' WHERE id = $1", [mb]);
    const foto = async () => JSON.stringify([await q('SELECT * FROM missions WHERE id = ANY($1::int[]) ORDER BY id', [[ma, mb]]), await q('SELECT * FROM mission_matches ORDER BY id')]);
    const antes = await foto();
    for (const [method, p, corpo] of [
      ['PATCH', 'context', { context: 'outro' }], ['PATCH', 'commitment-window', { commitment_window: 'outro' }],
      ['POST', 'direction', { direction: 'menos' }], ['POST', 'weekdays', { mission_weekdays: [1, 2, 3] }],
      ['POST', 'match', {}], ['POST', 'abandon', {}], ['POST', 'continue-solo', {}], ['DELETE', 'waiting']
    ]) {
      const r = await call(method, `/api/missions/${ma}/${p}`, b, corpo);
      assert.equal(r.status, 404, `${p}: ${JSON.stringify(r.body)}`);
      assert.equal(await foto(), antes, p);
    }
    // Pela própria missão, sair encerra o par e a outra continua em Solo.
    assert.equal((await call('POST', `/api/missions/${ma}/abandon`, a, {})).status, 200);
    assert.deepEqual((await q('SELECT status, mode, partner_id FROM missions WHERE id = ANY($1::int[]) ORDER BY id', [[ma, mb]])),
      [{ status: 'abandoned', mode: 'solo', partner_id: null }, { status: 'completed', mode: 'solo', partner_id: null }]);
  });
});
