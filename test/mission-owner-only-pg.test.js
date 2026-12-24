// O que é só do dono da missão não chega a mais ninguém, no Postgres DE
// VERDADE (local e descartável): descrição, «quando e onde», «quando der
// vontade», «passei do limite», nota e contato. E quem não pode ler a
// descrição não a troca nem a apaga.
// Pulado sem OWNER_ONLY_TEST_DATABASE_URL apontando para um banco LOCAL chamado
// nexus_owner_only_test (o teste APAGA o esquema dele). Só dados falsos; a IA é
// falsa e nada sai da máquina.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.OWNER_ONLY_TEST_DATABASE_URL || '';
const localTestDb = /nexus_owner_only_test/.test(dbUrl)
  && /localhost|127\.0\.0\.1|\/var\/run\/postgresql|host=\//.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const psqlFile = (file) => execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
  '-c', 'SET client_min_messages TO warning', '-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });

test('Postgres: o que é só do dono da missão', {
  skip: localTestDb ? false : 'Defina OWNER_ONLY_TEST_DATABASE_URL para um Postgres local descartável (nexus_owner_only_test).',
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

  process.env.DATABASE_URL = dbUrl;
  process.env.DATABASE_SSL = 'disable';
  process.env.JWT_SECRET = 'teste-apenas-local';
  process.env.NODE_ENV = 'test';
  process.env.ANTHROPIC_API_KEY = 'falsa';
  const jwt = require('jsonwebtoken');
  const express = require('express');
  const { db } = require('../lib/db');
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });
  const assistant = require('../routes/assistant');
  const { installFakeAI } = require('./helpers/fake-ai');
  const sent = [];
  t.after(installFakeAI(assistant, { getReply: () => ({ text: 'Siga com calma.' }), sent }));

  const app = express();
  app.use(express.json());
  app.use('/api/users', require('../routes/users'));
  app.use('/api/missions', require('../routes/missions'));
  app.use('/api/checkins', require('../routes/checkins'));
  app.use('/api/messages', require('../routes/messages'));
  app.use('/api/vertice', require('../routes/vertice'));
  app.use('/api/porta-aberta', require('../routes/porta-aberta'));
  app.use('/api/communities', require('../routes/communities'));
  app.use('/api/assistant/duo', require('../routes/assistant-duo'));
  app.use('/api/assistant', assistant);
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  async function call(method, p, user, body) {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, {
      method,
      headers: { ...(user ? { Authorization: `Bearer ${jwt.sign({ userId: user }, process.env.JWT_SECRET)}` } : {}), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: r.status, body: await r.json() };
  }

  const [DONO, PAR, ESTRANHO, RIVAL] = [1, 2, 3, 4];
  for (const u of [DONO, PAR, ESTRANHO, RIVAL]) {
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES ($1, $2, $3, 'x', NOW())`,
      [u, `falso${u}`, `falso${u}@exemplo.test`]);
  }
  // Título curto e sem foco de estudo: sem descrição, o Grande Irmão a pediria.
  async function missao(id, { par = null, mode = 'solo', dono = DONO, context = 'descricao-privada', antiga = 'antiga-privada' } = {}) {
    await q(`INSERT INTO missions (id, user_id, partner_id, title, category, description, daily_minimum, commitment_window, context,
               urge_plan, direction, user_contact, partner_contact, mode, status, started_at, pair_started_at, ends_at)
             VALUES ($1, $2, $3, 'Meu app', 'habito', $6, 'minimo-visto', 'janela-privada', $5, 'vontade-privada', 'menos',
               'contato-privado', NULL, $4, 'active', NOW() - INTERVAL '3 days', NOW() - INTERVAL '1 day', NOW() + INTERVAL '27 days')`,
    [id, dono, par, mode, context, antiga]);
    await q(`INSERT INTO checkins (mission_id, user_id, day_number, completed, note, relapse) VALUES ($1, $2, 1, TRUE, 'nota-privada', TRUE)`, [id, dono]);
  }
  const contexto = async (id) => (await q('SELECT context FROM missions WHERE id = $1', [id]))[0].context;
  const PRIVADOS = ['descricao-privada', 'antiga-privada', 'janela-privada', 'vontade-privada', 'nota-privada', 'contato-privado'];
  // Tudo o que a pessoa consegue ler sobre a missão.
  async function tudo(id, quem) {
    const partes = [];
    for (const p of ['/api/missions', `/api/missions/${id}`, `/api/checkins/${id}`, `/api/checkins/${id}/score`, `/api/checkins/${id}/streak`,
      `/api/vertice/message?mission_id=${id}`, `/api/messages/${id}`, `/api/porta-aberta/${id}`,
      `/api/communities/smart-suggest/${id}`, `/api/assistant/duo/${id}`, `/api/assistant/duo/${id}/notes`, '/api/users/me']) {
      partes.push([p, await call('GET', p, quem)]);
    }
    return partes;
  }
  const vazou = (x) => PRIVADOS.filter((s) => JSON.stringify(x).includes(s));

  await missao(10, { par: PAR, mode: 'parceiro' });

  await t.test('Duo: o dono lê o que é dele; o parceiro lê a missão, sem nada do dono', async () => {
    const doDono = await tudo(10, DONO);
    assert.deepEqual(vazou(doDono), PRIVADOS.slice(0, 5));
    const doPar = await tudo(10, PAR);
    assert.deepEqual(vazou(doPar), []);
    const detalhe = doPar.find(([p]) => p === '/api/missions/10')[1];
    assert.equal(detalhe.status, 200);
    for (const campo of ['context', 'description', 'commitment_window', 'urge_plan', 'user_contact']) assert.ok(!(campo in detalhe.body), campo);
    assert.equal(detalhe.body.daily_minimum, 'minimo-visto');
    assert.equal(doPar.find(([p]) => p === '/api/missions')[1].body.length, 1);
    assert.ok(!/"relapse":true|"relapse_days":\[1/.test(JSON.stringify(doPar)));
    assert.deepEqual(vazou(await tudo(10, ESTRANHO)), []);
    assert.equal((await call('GET', '/api/missions/10', ESTRANHO)).status, 404);
  });

  await t.test('negado: parceiro, estranho e sem login não trocam nem apagam a descrição', async () => {
    for (const texto of ['texto do outro', '', null]) {
      for (const quem of [PAR, ESTRANHO]) {
        const r = await call('PATCH', '/api/missions/10/context', quem, { context: texto });
        assert.equal(r.status, 404);
        assert.deepEqual(vazou(r), []);
      }
      assert.equal((await call('PATCH', '/api/missions/10/context', null, { context: texto })).status, 401);
    }
    assert.equal(await contexto(10), 'descricao-privada');
    // As recusas não gastam o teto do dia: passa de 5 e continua 404.
    for (let i = 0; i < 6; i += 1) assert.equal((await call('PATCH', '/api/missions/10/context', PAR, { context: 'x' })).status, 404);
    // O dono troca, apaga e escreve de novo.
    assert.equal((await call('PATCH', '/api/missions/10/context', DONO, { context: '' })).body.context, null);
    assert.equal((await call('PATCH', '/api/missions/10/context', DONO, { context: 'descricao-privada' })).body.context, 'descricao-privada');
  });

  await t.test('negado: missão terminada responde 404 ao parceiro e 409 ao dono', async () => {
    await missao(11, { par: PAR, mode: 'parceiro' });
    await q("UPDATE missions SET status = 'completed' WHERE id = 11");
    assert.equal((await call('PATCH', '/api/missions/11/context', PAR, { context: 'x' })).status, 404);
    assert.equal((await call('PATCH', '/api/missions/11/context', DONO, { context: 'x' })).status, 409);
  });

  await t.test('Grande Irmão da dupla: responde aos dois, sem a descrição, e não pede a ninguém', async () => {
    for (const quem of [DONO, PAR]) assert.equal((await call('POST', '/api/assistant/duo/10/consent', quem, { consent: true })).status, 200);
    for (const comTexto of [true, false]) {
      await q('UPDATE missions SET context = $1 WHERE id = 10', [comTexto ? 'descricao-privada' : null]);
      for (const quem of [DONO, PAR]) {
        sent.length = 0;
        const r = await call('POST', '/api/assistant/duo/10/ask', quem, { question: 'O que faço hoje?' });
        assert.equal(r.body.source, 'ai', JSON.stringify(r.body));
        assert.equal(sent.length, 1);
        assert.deepEqual(vazou(sent), []);
        assert.match(sent[0].body, /Meu app/);
      }
    }
  });

  await t.test('texto privado do dono com alerta: só o dono vê a ajuda', async () => {
    for (const campo of ['context', 'commitment_window']) {
      await missao(campo === 'context' ? 12 : 13, { par: PAR, mode: 'parceiro' });
      const id = campo === 'context' ? 12 : 13;
      await q(`UPDATE missions SET ${campo} = 'eu quero me matar' WHERE id = $1`, [id]);
      const doPar = await call('POST', `/api/assistant/duo/${id}/ask`, PAR, { question: 'O que faço hoje?' });
      assert.equal(doPar.status, 403, campo);
      assert.equal(doPar.body.code, 'duo_consent_required');
      assert.equal(doPar.body.crisis, undefined);
      assert.equal((await call('POST', `/api/assistant/duo/${id}/ask`, DONO, { question: 'O que faço hoje?' })).body.crisis, true, campo);
    }
  });

  await t.test('Solo: o dono é perguntado e a descrição dele vai; quem não é dono não a recebe nem fica preso', async () => {
    // Sem o campo antigo: com ele, o Grande Irmão não pede a descrição ao dono.
    await missao(14, { antiga: null });
    sent.length = 0;
    assert.equal((await call('POST', '/api/assistant/mission', DONO, { mission_id: 14, question: 'E agora?' })).body.source, 'ai');
    assert.deepEqual(vazou(sent), ['descricao-privada', 'janela-privada', 'nota-privada']);
    await q('UPDATE missions SET context = NULL WHERE id = 14');
    assert.equal((await call('POST', '/api/assistant/mission', DONO, { mission_id: 14, question: 'E agora?' })).body.needs_context, true);
    assert.equal((await call('POST', '/api/assistant/mission', PAR, { mission_id: 14, question: 'E agora?' })).status, 404);
    // Linha antiga: modo Solo que ainda guarda um parceiro.
    for (const texto of ['descricao-privada', null]) {
      await q('UPDATE missions SET partner_id = $2, context = $1 WHERE id = 14', [texto, RIVAL]);
      sent.length = 0;
      const r = await call('POST', '/api/assistant/mission', RIVAL, { mission_id: 14, question: 'E agora?' });
      assert.equal(r.body.source, 'ai', JSON.stringify(r.body));
      assert.deepEqual(vazou(sent), []);
    }
  });

  await t.test('Rival: cada um com a sua missão; nada privado do outro, nem a escrita', async () => {
    await missao(20, { par: RIVAL, mode: 'rival' });
    await missao(21, { par: DONO, mode: 'rival', dono: RIVAL, context: 'descricao-do-rival' });
    await q("INSERT INTO mission_matches (mission_a_id, mission_b_id, mode, started_at) VALUES (20, 21, 'rival', NOW())");
    await q("UPDATE missions SET commitment_window = NULL, urge_plan = NULL, description = NULL, user_contact = NULL WHERE id = 21");
    await q("UPDATE checkins SET note = NULL WHERE mission_id = 21");
    for (const id of [20, 21]) assert.deepEqual(vazou(await tudo(id, RIVAL)), [], String(id));
    assert.ok(!JSON.stringify([await call('GET', '/api/missions/21', DONO), await call('GET', '/api/missions', DONO)]).includes('descricao-do-rival'));
    assert.equal((await call('PATCH', '/api/missions/20/context', RIVAL, { context: 'x' })).status, 404);
    assert.equal(await contexto(20), 'descricao-privada');
  });

  await t.test('procurar par: a resposta não leva contato de ninguém', async () => {
    await q("UPDATE missions SET partner_contact = 'contato-do-parceiro' WHERE id = 10");
    const r = await call('POST', '/api/missions/10/match', DONO, {});
    assert.equal(r.status, 200);
    assert.equal(r.body.mission.id, 10);
    assert.ok(!/contato-/.test(JSON.stringify(r.body)));
    assert.equal((await call('POST', '/api/missions/10/match', PAR, {})).status, 404);
  });
});
