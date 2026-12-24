// Excluir a conta do DONO, em cada combinação de par, no Postgres DE VERDADE
// (local e descartável). Os pares nascem e acabam pelas rotas do app.
// - Duo por convite: a missão passa a quem fica, também quando ela já teve um
//   par encerrado em mission_matches (Rival ou Duo antigo).
// - Par por mission_matches, ativo ou com resto antigo: o outro já tem a
//   missão dele e não recebe uma segunda (PR 26).
// - Quem criou a missão e saiu do Duo ANTES de excluir a conta: a missão fica
//   com quem a continua, sem os textos do contrato de quem saiu e sem perder
//   nada do que quem ficou escreveu.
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
  const { ACCOUNT_DELETION_LOCK_SQL, TRANSFERRED_MISSION_TITLE } = require('../lib/account-deletion');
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

  // ---------- Saiu do Duo antes e só depois excluiu a conta ----------
  // Uma cena por vez no banco: nadaDe procura o texto do dono em tudo.
  const soCena = async (o) => { await q('DELETE FROM missions'); return cena(o); };
  const CONTRATO = ['why_it_matters', 'fallback_plan', 'study_focus', 'study_current_stage', 'study_target_outcome', 'subject'];
  const doAutor = async (m, nome, minimo) => {
    const l = await linha(m);
    assert.deepEqual([l.title, l.daily_minimum, ...CONTRATO.map((c) => l[c])], [`texto-${nome}`, minimo, ...CONTRATO.map(() => `texto-${nome}`)]);
  };
  const semAutor = async (m, minimo = null) => {
    const l = await linha(m);
    assert.deepEqual([l.title, l.daily_minimum, ...CONTRATO.map((c) => l[c])], [TRANSFERRED_MISSION_TITLE, minimo, ...CONTRATO.map(() => null)]);
    return l;
  };
  const sair = async (u, m) => ok(await call('POST', `/api/missions/${m}/abandon`, u, {}));
  const trocar = async (u, m, limite) => {
    await q("UPDATE users SET health_consent_at = NOW(), health_consent_version = 'teste' WHERE id = $1", [u]);
    ok(await call('POST', `/api/missions/${m}/direction`, u, { direction: 'menos', ...limite }));
  };

  await t.test('o dono sai do Duo e depois exclui a conta: o contrato dele sai, o que quem ficou escreveu fica', async () => {
    for (const saida of ['abandon', 'continue-solo']) {
      const c = await soCena({ duo: 'novo' });
      ok(await call('POST', `/api/missions/${c.m}/${saida}`, saida === 'abandon' ? c.dono : c.novo, {}));
      // Só sair não apaga o contrato: o par já via, e segue a missão com ele.
      await doAutor(c.m, 'dono', 'texto-dono');
      ok(await call('PATCH', `/api/missions/${c.m}/commitment-window`, c.novo, { commitment_window: 'janela-de-quem-ficou' }));
      ok(await call('PATCH', `/api/missions/${c.m}/context`, c.novo, { context: 'descricao-de-quem-ficou' }));
      const propria = await missao(c.novo, 'novo');
      assert.equal((await excluir(c.dono, ['outra', 'senha'].join('-'))).status, 403);
      await doAutor(c.m, 'dono', 'texto-dono');
      ok(await excluir(c.dono));
      const m = await semAutor(c.m);
      assert.deepEqual([m.user_id, m.status, m.mode, m.commitment_window, m.context, m.user_contact],
        [c.novo, 'active', 'solo', 'janela-de-quem-ficou', 'descricao-de-quem-ficou', 'texto-fica']);
      assert.deepEqual(await q('SELECT user_id, note FROM checkins WHERE mission_id = $1', [c.m]), [{ user_id: c.novo, note: 'texto-fica' }]);
      await nadaDe(c);
      await doAutor(propria, 'novo', 'texto-novo');
      ok(await call('POST', '/api/checkins', c.novo, { mission_id: c.m }), 201);
    }
  });

  await t.test('missão já terminada e missão em que quem ficou já tem outro par: o contrato também sai', async () => {
    const a = await soCena({ duo: 'novo' });
    await sair(a.dono, a.m);
    await q("UPDATE missions SET status = 'completed' WHERE id = $1", [a.m]);
    ok(await excluir(a.dono));
    assert.equal((await semAutor(a.m)).status, 'completed');
    await nadaDe(a);
    const b = await soCena({ duo: 'novo' });
    await sair(b.dono, b.m);
    await convidar('duo', b.novo, b.m, b.ex);
    ok(await excluir(b.dono));
    const m = await semAutor(b.m);
    assert.deepEqual([m.user_id, m.partner_id, m.mode], [b.novo, b.ex, 'parceiro']);
    await nadaDe(b);
  });

  await t.test('negado: quem não escreveu a missão exclui a conta e nada dela muda', async () => {
    // O parceiro sai e exclui a conta; o contrato é do dono.
    const a = await soCena({ duo: 'novo' });
    await sair(a.novo, a.m);
    ok(await excluir(a.novo));
    await doAutor(a.m, 'dono', 'texto-dono');
    // Convite que ninguém usou, ou só preparado: não prova nada.
    ok(await call('POST', '/api/invites', a.dono, { mission_id: a.m, kind: 'duo' }), 201);
    ok(await excluir(a.ex));
    await doAutor(a.m, 'dono', 'texto-dono');
    // Rival: cada um tem a sua missão; a do outro fica como está.
    const b = await soCena({ antigo: 'encerrado' });
    ok(await excluir(b.dono));
    await exIntacto(b);
    // Quem recebeu a missão, convidou outra pessoa e saiu também não a escreveu.
    const d = await soCena({ duo: 'novo' });
    await sair(d.dono, d.m);
    ok(await call('POST', '/api/invites', d.novo, { mission_id: d.m, kind: 'duo' }), 201); // ninguém usou
    await convidar('duo', d.novo, d.m, d.ex);
    await sair(d.novo, d.m);
    ok(await excluir(d.novo));
    await doAutor(d.m, 'dono', 'texto-dono');
    assert.equal((await linha(d.m)).user_id, d.ex);
    // ... e quem a escreveu ainda consegue levar o texto dele.
    assert.equal((await q('SELECT 1 FROM mission_invites WHERE used_by = $1 OR created_by = $1', [d.novo])).length, 0);
    ok(await excluir(d.dono));
    await semAutor(d.m);
    await nadaDe(d);
  });

  await t.test('quem escreveu volta a ser dono: a saída da outra pessoa não toca no texto dele', async () => {
    const c = await soCena({ duo: 'novo' });
    await sair(c.dono, c.m);
    await convidar('duo', c.novo, c.m, c.dono);
    await sair(c.novo, c.m);
    ok(await excluir(c.novo));
    await doAutor(c.m, 'dono', 'texto-dono');
    ok(await excluir(c.dono));
    assert.equal(await linha(c.m), undefined);
  });

  await t.test('mínimo na troca para «de parar»: sai o de quem escreveu, nunca o de quem ficou', async () => {
    const limite = { daily_minimum: 'limite-novo' };
    // Quem ficou trocou depois: o limite e o plano são dele.
    const a = await soCena({ duo: 'novo' });
    await sair(a.dono, a.m);
    await trocar(a.novo, a.m, { ...limite, urge_plan: 'plano-de-quem-ficou' });
    ok(await excluir(a.dono));
    assert.equal((await semAutor(a.m, 'limite-novo')).urge_plan, 'plano-de-quem-ficou');
    // O dono trocou antes do Duo.
    const b = await soCena();
    await trocar(b.dono, b.m, limite);
    await convidar('duo', b.dono, b.m, b.novo);
    await sair(b.dono, b.m);
    ok(await excluir(b.dono));
    await semAutor(b.m);
    // O dono trocou durante o Duo: o aviso foi para o parceiro.
    const c = await soCena({ duo: 'novo' });
    await trocar(c.dono, c.m, limite);
    await sair(c.dono, c.m);
    ok(await excluir(c.dono));
    await semAutor(c.m);
    // O aviso já foi limpo, mas o dono registrou um dia depois da troca.
    const d = await soCena({ duo: 'novo' });
    await trocar(d.dono, d.m, limite);
    await q('DELETE FROM notification_log WHERE mission_id = $1', [d.m]);
    ok(await call('POST', '/api/checkins', d.dono, { mission_id: d.m }), 201);
    await sair(d.dono, d.m);
    ok(await excluir(d.dono));
    await semAutor(d.m);
  });

  await t.test('negado: quem escreveu saiu, voltou como parceiro e registrou; o limite de quem ficou não sai', async () => {
    const c = await soCena({ duo: 'novo' });
    await sair(c.dono, c.m);
    await convidar('duo', c.novo, c.m, c.dono);
    await trocar(c.novo, c.m, { daily_minimum: 'limite-de-quem-ficou' });
    ok(await call('POST', '/api/checkins', c.dono, { mission_id: c.m }), 201);
    ok(await excluir(c.dono));
    await semAutor(c.m, 'limite-de-quem-ficou');
  });

  await t.test('negado: várias trocas de mãos: convite antigo à mesma pessoa não prova que o limite é de quem saiu', async () => {
    const c = await soCena({ duo: 'novo' });
    await sair(c.novo, c.m);
    await convidar('duo', c.dono, c.m, c.ex);
    await sair(c.dono, c.m);
    await convidar('duo', c.ex, c.m, c.novo);
    await trocar(c.ex, c.m, { daily_minimum: 'limite-do-dono-de-hoje' });
    ok(await excluir(c.dono));
    assert.equal((await semAutor(c.m, 'limite-do-dono-de-hoje')).user_id, c.ex);
    // Sem o aviso também não: na dúvida, fica.
    const d = await soCena({ duo: 'novo' });
    await sair(d.dono, d.m);
    await trocar(d.novo, d.m, { daily_minimum: 'limite-do-dono-de-hoje' });
    await convidar('duo', d.novo, d.m, d.ex);
    ok(await excluir(d.dono));
    await semAutor(d.m, 'limite-do-dono-de-hoje');
  });

  await t.test('várias trocas de mãos: a missão voltou a quem escreveu, que trocou o limite e saiu: o limite sai', async () => {
    const c = await soCena({ duo: 'novo' });
    await sair(c.dono, c.m);
    await convidar('duo', c.novo, c.m, c.dono);
    await sair(c.novo, c.m);
    await convidar('duo', c.dono, c.m, c.ex);
    await trocar(c.dono, c.m, { daily_minimum: 'limite-de-quem-saiu' });
    await sair(c.dono, c.m);
    ok(await excluir(c.dono));
    await semAutor(c.m);
    // Trocou no Duo, saiu, e quem ficou convidou outra pessoa depois.
    const d = await soCena({ duo: 'novo' });
    await trocar(d.dono, d.m, { daily_minimum: 'limite-de-quem-saiu' });
    await sair(d.dono, d.m);
    await convidar('duo', d.novo, d.m, d.ex);
    ok(await excluir(d.dono));
    await semAutor(d.m);
  });

  await t.test('corrida: as duas pessoas excluem a conta juntas, sem erro para nenhuma', async () => {
    for (let i = 0; i < 40; i += 1) {
      const c = await soCena({ duo: 'novo' });
      if (i % 2) await sair(c.dono, c.m);
      const r = await Promise.all((i % 4 < 2 ? [c.dono, c.novo] : [c.novo, c.dono]).map((u) => excluir(u)));
      assert.deepEqual(r.map((x) => x.status), [200, 200], `rodada ${i}`);
      assert.equal(await linha(c.m), undefined);
      assert.deepEqual(await missoesDe(c.novo), []);
      await nadaDe(c);
    }
  });

  // Tudo o que o banco guarda, para provar que nada mudou.
  const retrato = async () => {
    const tudo = {};
    for (const { t: tabela } of await q("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1")) {
      tudo[tabela] = await q(`SELECT to_jsonb(${tabela})::text AS l FROM ${tabela} ORDER BY 1`);
    }
    return tudo;
  };
  const ocupado = (r) => {
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, { error: 'Não foi possível excluir agora. Nada foi apagado. Espere alguns segundos e tente de novo.', code: 'deletion_busy' });
  };

  await t.test('negado: exclusão parada e fila cheia: 503 calmo, nada apagado e as outras rotas respondem', async () => {
    const c = await soCena({ duo: 'novo' });
    const fila = [c.dono, c.novo, c.ex, await pessoa('fila'), await pessoa('fila'), await pessoa('fila'), await pessoa('fila')];
    const antes = await retrato();
    await q('BEGIN');
    await q(ACCOUNT_DELETION_LOCK_SQL);
    const comeco = Date.now();
    const pedidos = Promise.all(fila.map((u) => excluir(u)));
    try {
      await new Promise((r) => setTimeout(r, 700));
      for (let i = 0; i < 5; i += 1) {
        const inicio = Date.now();
        ok(await call('GET', `/api/missions/${c.m}`, c.novo));
        assert.ok(Date.now() - inicio < 1000, 'outra rota esperou pela fila das exclusões');
      }
      (await pedidos).forEach(ocupado);
      assert.ok(Date.now() - comeco < 8000, 'a espera tem limite');
    } finally {
      await q('ROLLBACK');
      await pedidos.catch(() => {});
    }
    assert.deepEqual(await retrato(), antes);
    // O limite não fica nas conexões do Pool.
    const limites = await Promise.all(Array.from({ length: 5 }, () => db.query('SELECT pg_sleep(0.05), current_setting(\'lock_timeout\') AS v')));
    assert.deepEqual(limites.map((r) => r.rows[0].v), ['0', '0', '0', '0', '0']);
    // Solta a trava, tentar de novo funciona, e a vaga na fila foi devolvida.
    ok(await excluir(c.dono));
    await passou(c);
    for (const u of fila.slice(1)) ok(await excluir(u));
  });

  await t.test('negado: linha presa no meio da exclusão: 503 e o que já tinha saído volta', async () => {
    const c = await soCena({ duo: 'novo' });
    await q("INSERT INTO duo_assistant_consents (mission_id, user_id, pair_started_at, version) VALUES ($1, $2, NOW(), 'teste')", [c.m, c.dono]);
    const antes = await retrato();
    await q('BEGIN');
    await q('SELECT 1 FROM missions WHERE id = $1 FOR UPDATE', [c.m]);
    try { ocupado(await excluir(c.dono)); } finally { await q('ROLLBACK'); }
    assert.deepEqual(await retrato(), antes);
    ok(await excluir(c.dono));
    await passou(c);
  });

  await t.test('sair e excluir ao mesmo tempo: o contrato sai em qualquer ordem', async () => {
    for (let i = 0; i < 12; i += 1) {
      const c = await soCena({ duo: 'novo' });
      const [s, e] = await Promise.all([call('POST', `/api/missions/${c.m}/abandon`, c.dono, {}), excluir(c.dono)]);
      // Um dos dois pode ceder à trava do outro; nesse caso, exclui de novo.
      if (e.status !== 200) ok(await excluir(c.dono));
      assert.ok([200, 401, 404, 500].includes(s.status), String(s.status));
      await semAutor(c.m);
      await nadaDe(c);
    }
  });

  await t.test('antes da migração 012 (sem convites) a exclusão segue', async () => {
    const c = await soCena();
    await q('ALTER TABLE mission_invites RENAME TO convites_fora');
    try { ok(await excluir(c.dono)); } finally { await q('ALTER TABLE convites_fora RENAME TO mission_invites'); }
    assert.equal(await linha(c.m), undefined);
  });
});
