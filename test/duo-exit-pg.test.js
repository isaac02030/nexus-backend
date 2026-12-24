// Fim do Duo na mesma missão, no Postgres DE VERDADE (local e descartável):
// o texto privado de quem saiu não fica com quem continua, em nenhum caminho.
// Pulado sem DUO_EXIT_TEST_DATABASE_URL apontando para um banco LOCAL chamado
// nexus_duo_exit_test (o teste APAGA o esquema dele). Só dados falsos; a IA é
// falsa e nada sai da máquina.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.DUO_EXIT_TEST_DATABASE_URL || '';
const localTestDb = /nexus_duo_exit_test/.test(dbUrl)
  && /localhost|127\.0\.0\.1|\/var\/run\/postgresql|host=\//.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const psqlFile = (file) => execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
  '-c', 'SET client_min_messages TO warning', '-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });

test('Postgres: fim do Duo na mesma missão', {
  skip: localTestDb ? false : 'Defina DUO_EXIT_TEST_DATABASE_URL para um Postgres local descartável (nexus_duo_exit_test).',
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
  process.env.ANTHROPIC_API_KEY = 'falsa';
  const jwt = require('jsonwebtoken');
  const express = require('express');
  const { db } = require('../lib/db');
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });
  const assistant = require('../routes/assistant');
  const invites = require('../routes/invites');
  const { installFakeAI } = require('./helpers/fake-ai');
  const sent = [];
  t.after(installFakeAI(assistant, { getReply: () => ({ text: 'Siga com calma.' }), sent }));

  const app = express();
  app.use(express.json());
  app.use('/api/users', require('../routes/users'));
  app.use('/api/missions', require('../routes/missions'));
  app.use('/api/checkins', require('../routes/checkins'));
  app.use('/api/messages', require('../routes/messages'));
  app.use('/api/invites', invites);
  app.use('/api/vertice', require('../routes/vertice'));
  app.use('/api/assistant', assistant);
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

  const senha = ['senha', 'de', 'teste', '1'].join('-');
  const hash = await require('bcryptjs').hash(senha, 4);
  let proximo = 0;

  // Uma missão nova com dono e parceiro novos. Cada texto diz de quem é.
  async function duo({ par = true } = {}) {
    proximo += 1;
    const id = proximo;
    const dono = id * 10 + 1;
    const parceiro = id * 10 + 2;
    for (const u of [dono, parceiro]) {
      await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at, health_consent_at, health_consent_version, reminder_time, timezone)
               VALUES ($1, $2, $3, $4, NOW(), NOW(), 'x', '08:00', 'Europe/Lisbon')`, [u, `falso${u}`, `falso${u}@exemplo.test`, hash]);
    }
    await q(`INSERT INTO missions (id, user_id, partner_id, title, category, description, daily_minimum, commitment_window,
               why_it_matters, fallback_plan, study_focus, study_current_stage, study_target_outcome, subject, area,
               context, urge_plan, direction, user_contact, partner_contact, mode, status, started_at, pair_started_at, ends_at)
             VALUES ($1, $2, $3, 'titulo-visto', 'habito', 'antiga-do-dono', 'minimo-visto', 'janela-do-dono',
               'porque-visto', 'plano-visto', 'foco-visto', 'etapa-vista', 'objetivo-visto', 'assunto-visto', 'mente',
               'contexto-do-dono', 'vontade-do-dono', 'menos', 'contato-do-dono', 'contato-do-parceiro', $4, 'active',
               NOW() - INTERVAL '3 days', $5, NOW() + INTERVAL '27 days')`,
    [id, dono, par ? parceiro : null, par ? 'parceiro' : 'solo', par ? new Date(Date.now() - 86400000) : null]);
    for (const [u, quem] of par ? [[dono, 'dono'], [parceiro, 'parceiro']] : [[dono, 'dono']]) {
      await q(`INSERT INTO checkins (mission_id, user_id, day_number, completed, note, relapse) VALUES ($1, $2, 1, TRUE, $3, TRUE)`,
        [id, u, `nota-do-${quem}`]);
      await q(`INSERT INTO assistant_contexts (user_id, mission_id, summary, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL '20 days')`,
        [u, id, `memoria-do-${quem}`]);
      if (par) {
        await q(`INSERT INTO duo_assistant_notes (mission_id, pair_started_at, author_id, question, answer)
                 SELECT id, pair_started_at, $2, $3, 'resposta' FROM missions WHERE id = $1`, [id, u, `pergunta-do-${quem}`]);
      }
    }
    return { id, dono, parceiro };
  }
  const linha = async (id) => (await q('SELECT * FROM missions WHERE id = $1', [id]))[0];

  // Tudo o que quem continua recebe do servidor, a linha da missão no banco e
  // o que iria para a IA na primeira pergunta depois da saída.
  async function tudoDe(m, quem) {
    const partes = [await linha(m.id)];
    for (const p of [`/api/missions/${m.id}`, '/api/missions', `/api/checkins/${m.id}`, `/api/vertice/message?mission_id=${m.id}`]) {
      const r = await call('GET', p, quem);
      assert.equal(r.status, 200, p);
      partes.push(r.body);
    }
    const antes = sent.length;
    if (partes[0].mode === 'solo') {
      if (!partes[0].context) await call('PATCH', `/api/missions/${m.id}/context`, quem, { context: 'texto novo de quem fica' });
      const r = await call('POST', '/api/assistant/mission', quem, { mission_id: m.id, question: 'O que faço hoje?' });
      assert.equal(r.body.source, 'ai', JSON.stringify(r.body));
      assert.equal(sent.length, antes + 1);
      partes.push(sent[antes].body);
    }
    return JSON.stringify(partes);
  }
  const PRIVADOS = (de) => ['janela', 'vontade', 'contexto', 'antiga', 'nota', 'contato', 'memoria', 'pergunta'].map((c) => `${c}-do-${de}`);
  const VISTOS = ['titulo-visto', 'minimo-visto', 'porque-visto', 'plano-visto', 'foco-visto', 'etapa-vista',
    'objetivo-visto', 'assunto-visto'];

  // ---------- reprodução: o que sobra de quem saiu, por caminho ----------
  const sair = (rota, papel) => async (m) => call('POST', `/api/missions/${m.id}/${rota}`, m[papel], {});
  const excluir = (papel) => async (m) => call('DELETE', '/api/users/me', m[papel], { password: senha });
  const bloquear = (papel) => async (m) => call('POST', `/api/messages/${m.id}/block`, m[papel], {});
  const CAMINHOS = [
    ['o dono sai (abandon)', sair('abandon', 'dono'), 'parceiro'],
    ['o parceiro sai (abandon)', sair('abandon', 'parceiro'), 'dono'],
    ['o parceiro continua (continue-solo)', sair('continue-solo', 'parceiro'), 'parceiro'],
    ['o dono continua (continue-solo)', sair('continue-solo', 'dono'), 'dono'],
    ['o dono exclui a conta', excluir('dono'), 'parceiro'],
    ['o parceiro exclui a conta', excluir('parceiro'), 'dono'],
    ['o dono bloqueia', bloquear('dono'), 'dono'],
    ['o parceiro bloqueia', bloquear('parceiro'), 'dono']
  ];
  const sobrou = {};
  for (const [nome, agir, fica] of CAMINHOS) {
    const m = await duo();
    const saiu = fica === 'dono' ? 'parceiro' : 'dono';
    const r = await agir(m);
    assert.equal(r.status, 200, `${nome}: ${JSON.stringify(r.body)}`);
    const depois = await linha(m.id);
    assert.equal(depois.user_id, m[fica], nome);
    assert.equal(depois.partner_id, null, nome);
    assert.equal(depois.status, 'active', nome);
    const tudo = await tudoDe(m, m[fica]);
    sobrou[nome] = PRIVADOS(saiu).filter((s) => tudo.includes(s));

    // Quem fica não perde o próprio texto (a descrição sai: decisão de 01/12).
    assert.ok(tudo.includes(`nota-do-${fica}`), `${nome}: nota de quem fica`);
    if (fica === 'dono') {
      assert.equal(depois.commitment_window, 'janela-do-dono', nome);
      assert.equal(depois.urge_plan, 'vontade-do-dono', nome);
      assert.equal(depois.description, 'antiga-do-dono', nome);
    }
    // O que o par já via no Duo continua (na exclusão de conta, a regra é outra).
    if (!nome.includes('exclui')) for (const v of VISTOS) assert.ok(tudo.includes(v), `${nome}: ${v}`);
    // Quem saiu não abre mais a missão nem escreve nela.
    if (!nome.includes('exclui')) {
      assert.equal((await call('GET', `/api/missions/${m.id}`, m[saiu])).status, 404, nome);
      for (const [campo, rota] of [['commitment_window', 'commitment-window'], ['context', 'context']]) {
        assert.equal((await call('PATCH', `/api/missions/${m.id}/${rota}`, m[saiu], { [campo]: 'texto tardio' })).status, 404, nome);
      }
      // O dia de quem saiu continua contado, com a marca só na linha dele.
      const [dele] = await q('SELECT completed, relapse, note FROM checkins WHERE mission_id = $1 AND user_id = $2', [m.id, m[saiu]]);
      assert.deepEqual([dele.completed, dele.relapse], [true, true], nome);
      if (saiu === 'dono') assert.equal(dele.note, null, nome);
    }
    for (const tabela of ['duo_assistant_notes', 'duo_assistant_consents']) {
      assert.equal((await q(`SELECT 1 FROM ${tabela} WHERE mission_id = $1`, [m.id])).length, 0, `${nome}: ${tabela}`);
    }
  }
  assert.deepEqual(sobrou, Object.fromEntries(CAMINHOS.map(([nome]) => [nome, []])));

  // ---------- a descrição que quem sai escreveu quando podia também não fica ----------
  for (const agir of [sair('abandon', 'parceiro'), bloquear('dono'), bloquear('parceiro')]) {
    const m = await duo();
    await q("UPDATE missions SET context = 'contexto-do-parceiro' WHERE id = $1", [m.id]);
    assert.equal((await agir(m)).status, 200);
    assert.ok(!(await tudoDe(m, m.dono)).includes('contexto-do-parceiro'));
  }

  // ---------- durante o Duo, e quando o prazo passa: nada muda de mãos ----------
  let m = await duo();
  const soDoDono = ['janela-do-dono', 'antiga-do-dono', 'vontade-do-dono', 'nota-do-dono', 'contato-do-dono'];
  const vistoPeloPar = async () => JSON.stringify([
    (await call('GET', `/api/missions/${m.id}`, m.parceiro)).body, (await call('GET', '/api/missions', m.parceiro)).body,
    (await call('GET', `/api/checkins/${m.id}`, m.parceiro)).body
  ]);
  for (const s of soDoDono) assert.ok(!(await vistoPeloPar()).includes(s), s);
  await q(`UPDATE missions SET ends_at = NOW() - INTERVAL '40 days' WHERE id = $1`, [m.id]);
  await require('../lib/mission-context-cleanup').sweepMissionContexts(db);
  let depois = await linha(m.id);
  assert.deepEqual([depois.user_id, depois.partner_id, depois.commitment_window], [m.dono, m.parceiro, 'janela-do-dono']);
  for (const s of soDoDono) assert.ok(!(await vistoPeloPar()).includes(s), s);

  // ---------- aceitar convite: a missão segue do dono ----------
  m = await duo({ par: false });
  const convite = 'a'.repeat(43);
  await q(`INSERT INTO mission_invites (mission_id, created_by, kind, token_hash, expires_at) VALUES ($1, $2, 'duo', $3, NOW() + INTERVAL '1 day')`,
    [m.id, m.dono, crypto.createHash('sha256').update(convite).digest('hex')]);
  let r = await call('POST', '/api/invites/accept', m.parceiro, { token: convite });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  depois = await linha(m.id);
  assert.deepEqual([depois.user_id, depois.partner_id, depois.commitment_window, depois.urge_plan],
    [m.dono, m.parceiro, 'janela-do-dono', 'vontade-do-dono']);
  for (const s of soDoDono) assert.ok(!(await vistoPeloPar()).includes(s), s);

  // ---------- par por mission_matches: cada um fica com a sua missão ----------
  for (const [rota, estado] of [['abandon', 'abandoned'], ['continue-solo', 'active']]) {
    const a = await duo({ par: false });
    const b = await duo({ par: false });
    await q(`INSERT INTO mission_matches (mission_a_id, mission_b_id, mode, started_at) VALUES ($1, $2, 'rival', NOW())`, [a.id, b.id]);
    await q(`UPDATE missions SET mode = 'rival', partner_id = $2 WHERE id = $1`, [a.id, b.dono]);
    await q(`UPDATE missions SET mode = 'rival', partner_id = $2 WHERE id = $1`, [b.id, a.dono]);
    assert.equal((await call('POST', `/api/missions/${a.id}/${rota}`, a.dono, {})).status, 200);
    const [la, lb] = [await linha(a.id), await linha(b.id)];
    assert.deepEqual([la.user_id, la.status, lb.user_id, lb.partner_id], [a.dono, estado, b.dono, null]);
    assert.deepEqual([lb.commitment_window, lb.urge_plan, lb.context], ['janela-do-dono', 'vontade-do-dono', 'contexto-do-dono']);
  }

  // ---------- negado: estranho; as outras missões de quem sai ----------
  m = await duo();
  const outra = await duo();
  await q('UPDATE missions SET user_id = $2 WHERE id = $1', [outra.id, m.dono]);
  await q('UPDATE checkins SET user_id = $2 WHERE mission_id = $1 AND user_id = $3', [outra.id, m.dono, outra.dono]);
  const foto = async (id) => JSON.stringify([await linha(id), await q('SELECT * FROM checkins WHERE mission_id = $1 ORDER BY id', [id]),
    await q('SELECT * FROM assistant_contexts WHERE mission_id = $1 ORDER BY user_id', [id]),
    await q('SELECT * FROM duo_assistant_notes WHERE mission_id = $1 ORDER BY id', [id])]);
  const [antes, antesOutra] = [await foto(m.id), await foto(outra.id)];
  for (const rota of ['abandon', 'continue-solo']) {
    assert.equal((await call('POST', `/api/missions/${m.id}/${rota}`, outra.parceiro, {})).status, 404);
  }
  assert.equal(await foto(m.id), antes);

  // ---------- tudo ou nada: se apagar falha no meio, a missão não muda ----------
  await q(`CREATE FUNCTION falha_de_teste() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'falha'; END $f$`);
  for (const tabela of ['duo_assistant_notes', 'checkins']) {
    await q(`CREATE TRIGGER falha BEFORE UPDATE OR DELETE ON ${tabela} FOR EACH ROW EXECUTE FUNCTION falha_de_teste()`);
    assert.equal((await call('POST', `/api/missions/${m.id}/abandon`, m.dono, {})).status, 500);
    assert.equal(await foto(m.id), antes, tabela);
    await q(`DROP TRIGGER falha ON ${tabela}`);
  }

  // ---------- os dois saem ao mesmo tempo, e a mesma pessoa toca duas vezes ----------
  const dois = await Promise.all([1, 2, 3].map(() => call('POST', `/api/missions/${m.id}/abandon`, m.dono, {})));
  assert.deepEqual(dois.map((x) => x.status).sort(), [200, 404, 404]);
  depois = await linha(m.id);
  assert.deepEqual([depois.user_id, depois.partner_id, depois.commitment_window], [m.parceiro, null, null]);
  assert.equal(await foto(outra.id), antesOutra);
  m = await duo();
  const ambos = await Promise.all([call('POST', `/api/missions/${m.id}/abandon`, m.dono, {}), call('POST', `/api/missions/${m.id}/abandon`, m.parceiro, {})]);
  assert.ok(ambos.every((x) => [200, 403, 404].includes(x.status)), JSON.stringify(ambos));
  depois = await linha(m.id);
  assert.ok([m.dono, m.parceiro].includes(depois.user_id));
  if (depois.user_id === m.parceiro) assert.equal(depois.commitment_window, null);
});
