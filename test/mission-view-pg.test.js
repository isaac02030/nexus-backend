// O que a outra pessoa do par recebe da missão, no SERVIDOR DE VERDADE
// (server.js) com Postgres local e descartável. Rival por convite, por busca
// (mission_matches) e antigo (uma linha só); Duo por convite e por busca.
// Pulado sem MISSION_VIEW_TEST_DATABASE_URL apontando para um banco LOCAL
// chamado nexus_mission_view_test (o teste APAGA o esquema dele). Só dados
// falsos; sem chave de IA nem de push, nada sai da máquina.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { RIVAL_VISIBLE } = require('../lib/mission-public');

const dbUrl = process.env.MISSION_VIEW_TEST_DATABASE_URL || '';
const localTestDb = /nexus_mission_view_test/.test(dbUrl)
  && /localhost|127\.0\.0\.1|\/var\/run\/postgresql|host=\//.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const SECRET = 'so-para-teste-local-0123456789abcdef';

// Cada texto do contrato leva o nome do campo e a letra de quem escreveu.
const TEXTOS = ['title', 'description', 'daily_minimum', 'commitment_window', 'why_it_matters', 'fallback_plan',
  'study_focus', 'study_current_stage', 'study_target_outcome', 'subject', 'context'];
const SO_DO_DONO = ['description', 'commitment_window', 'context', 'note'];
const contrato = (letra) => Object.fromEntries(TEXTOS.map((c) => [c, `${c}~${letra}`]));
const vistos = (dado, letra) => [...new Set([...JSON.stringify(dado).matchAll(new RegExp(`([a-z_]+)~${letra}(?![A-Za-z])`, 'g'))]
  .map((m) => m[1]))].sort();

test('Postgres: o que a outra pessoa do par recebe da missão', {
  skip: localTestDb ? false : 'Defina MISSION_VIEW_TEST_DATABASE_URL para um Postgres local descartável (nexus_mission_view_test).',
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
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES ($1, $2, $3, 'x', NOW())`,
      [ultimo, `falso${ultimo}`, `falso${ultimo}@exemplo.test`]);
    return ultimo;
  }
  // Seis dias por semana; o dia livre fica longe de hoje, em qualquer fuso.
  const livre = ((new Date().getUTCDay() + 2) % 7) + 1;
  const DIAS = [1, 2, 3, 4, 5, 6, 7].filter((d) => d !== livre);
  async function criar(user, letra, mode = 'solo') {
    const r = await call('POST', '/api/missions', user, {
      ...contrato(letra), category: 'habito', level: 'avancado', proof_mode: 'self_report', area: 'corpo', mission_weekdays: DIAS, mode
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  }
  async function convidar(kind, dono, missao, convidado, propria) {
    const { token } = (await call('POST', '/api/invites', dono, { mission_id: missao, kind })).body;
    const previa = await call('POST', '/api/invites/preview', convidado, { token });
    const aceite = await call('POST', '/api/invites/accept', convidado, { token, ...(propria ? { mission_id: propria } : {}) });
    assert.equal(aceite.status, 200, JSON.stringify(aceite.body));
    return { previa: previa.body.invite, aceite: aceite.body };
  }
  const linhasDoPar = async (id) => (await q(
    'SELECT COUNT(*)::int AS n FROM mission_matches WHERE mission_a_id = $1 OR mission_b_id = $1', [id]))[0].n === 0 ? 1 : 2;

  // «Ninguém vê a hora exata» (Privacidade): o registro de cada pessoa ganha
  // minuto e segundo só dela, e a outra pede tudo, pelas missões dos dois.
  async function semHoraDoOutro([a, idA], [b, idB]) {
    const marcas = [[a, '17:29'], [b, '41:53']];
    for (const [quem, marca] of marcas) {
      await q(`UPDATE checkins SET created_at = date_trunc('hour', created_at) + $2::interval WHERE user_id = $1`, [quem, `00:${marca}.123`]);
    }
    for (const [quem, , doOutro] of [[a, idA, '41:53'], [b, idB, '17:29']]) {
      for (const id of new Set([idA, idB])) {
        const r = { ...await tudo(id, quem), 'POST registro': await call('POST', '/api/checkins', quem, { mission_id: id }) };
        for (const [rota, resposta] of Object.entries(r)) {
          assert.ok(!JSON.stringify(resposta).includes(doOutro), `${rota}: hora do registro do outro`);
        }
      }
      const linhas = (await call('GET', '/api/missions', quem)).body;
      assert.ok(linhas.length);
      for (const m of linhas) {
        assert.ok(!('partner_last_checkin_at' in m));
        assert.equal(m.partner_last_checkin_day, 1, 'o dia do outro continua');
      }
    }
  }

  // Tudo o que alguém consegue pedir sobre a missão, leitura e escrita.
  async function tudo(id, quem) {
    const out = {};
    for (const [method, p, body] of [
      ['GET', '/api/missions'], ['GET', `/api/missions/${id}`],
      ['GET', `/api/checkins/${id}`], ['GET', `/api/checkins/${id}/score`], ['GET', `/api/checkins/${id}/streak`],
      ['GET', '/api/vertice/message'], ['GET', `/api/vertice/message?mission_id=${id}`],
      ['GET', `/api/messages/${id}`], ['GET', `/api/porta-aberta/${id}`],
      ['GET', `/api/communities/recommended/${id}`], ['GET', `/api/communities/smart-suggest/${id}`],
      ['GET', `/api/assistant/duo/${id}`], ['GET', `/api/assistant/duo/${id}/notes`],
      ['POST', '/api/assistant/mission', { mission_id: id, question: 'E agora?' }],
      ['POST', '/api/messages', { mission_id: id, content: `Bom dia ${quem}` }],
      ['PATCH', `/api/missions/${id}/context`, { context: 'outro' }],
      ['PATCH', `/api/missions/${id}/commitment-window`, { commitment_window: 'outro' }],
      ['POST', `/api/missions/${id}/match`, {}],
      ['POST', `/api/missions/${id}/direction`, { direction: 'menos' }],
      ['POST', `/api/missions/${id}/weekdays`, { mission_weekdays: DIAS }]
    ]) out[`${method} ${p.replace(String(id), ':id')}`] = await call(method, p, quem, body);
    return out;
  }
  const FORA_DO_RIVAL = ['title', 'category', 'direction', 'description', 'daily_minimum', 'commitment_window', 'why_it_matters',
    'fallback_plan', 'proof_mode', 'study_focus', 'study_current_stage', 'study_target_outcome', 'level', 'area', 'subject', 'context',
    'urge_plan', 'mission_weekdays', 'weekday_history', 'started_at', 'ends_at', 'created_at', 'user_contact', 'partner_contact'];

  // A missão «id» é de «dono» (letra); «rival» pede tudo.
  async function negadoAoRival(id, letra, rival) {
    await q(`INSERT INTO checkins (mission_id, user_id, day_number, completed, note)
             SELECT id, user_id, 1, TRUE, $2 FROM missions WHERE id = $1
             ON CONFLICT (mission_id, user_id, day_number) DO UPDATE SET note = $2`, [id, `note~${letra}`]);
    const r = await tudo(id, rival);
    for (const [rota, resposta] of Object.entries(r)) assert.deepEqual(vistos(resposta, letra), [], rota);
    const detalhe = r['GET /api/missions/:id'];
    assert.equal(detalhe.status, 200);
    for (const c of Object.keys(detalhe.body)) assert.ok([...RIVAL_VISIBLE, 'day', 'local_date'].includes(c), c);
    const linha = r['GET /api/missions'].body.find((m) => m.id === id) || {};
    const sequencia = r['GET /api/checkins/:id/streak'].body;
    for (const c of FORA_DO_RIVAL) {
      for (const [onde, corpo] of [['detalhe', detalhe.body], ['lista', linha], ['sequência', sequencia]]) assert.ok(!(c in corpo), `${onde}: ${c}`);
    }
    const recomendadas = r['GET /api/communities/recommended/:id'].body;
    assert.equal(recomendadas.area, null);
    assert.equal(recomendadas.subject, null);
    return r;
  }
  async function donoRecebeTudo(id, letra, dono) {
    for (const p of ['/api/missions', `/api/missions/${id}`]) {
      const m = [(await call('GET', p, dono)).body].flat().find((x) => x.id === id);
      for (const [c, valor] of Object.entries(contrato(letra))) assert.equal(m[c], valor, `${p}: ${c}`);
      assert.deepEqual(m.mission_weekdays, DIAS);
      assert.equal(m.category, 'habito');
      assert.equal(m.day, 1);
    }
    assert.deepEqual((await call('GET', `/api/checkins/${id}/streak`, dono)).body.mission_weekdays, DIAS);
    assert.equal((await call('GET', `/api/communities/recommended/${id}`, dono)).body.area, 'corpo');
    assert.match((await call('GET', `/api/vertice/message?mission_id=${id}`, dono)).body.message, /./);
  }
  // O que a tela Missão lê no Rival, tudo pela missão da própria pessoa.
  async function telaDoRival(minha, eu, outro) {
    const m = (await call('GET', `/api/missions/${minha}`, eu)).body;
    assert.equal(m.mode, 'rival');
    assert.equal(m.status, 'active');
    assert.equal(m.user_name, `falso${eu}`);
    assert.equal(m.partner_name, `falso${outro}`);
    assert.equal(m.duration_days, 30);
    const s = (await call('GET', `/api/checkins/${minha}/score`, eu)).body;
    assert.deepEqual(Object.keys(s.points).sort(), [`falso${eu}`, `falso${outro}`].sort());
    const dias = (await call('GET', `/api/checkins/${minha}`, eu)).body.progress[outro].checkins;
    assert.equal(dias[0].completed, true);
    assert.deepEqual(Object.keys(dias[0]).sort(), ['completed', 'day', 'difficult', 'logged_late']);
    return s.points;
  }
  const registrar = async (quem, id) => {
    const r = await call('POST', '/api/checkins', quem, { mission_id: id });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.checkin.user_id, quem);
    return r;
  };

  await t.test('Rival por convite, cada um com a sua missão', async () => {
    const [a, b, estranho] = [await pessoa(), await pessoa(), await pessoa()];
    const minhaA = (await criar(a, 'A')).mission.id;
    const minhaB = (await criar(b, 'B')).mission.id;
    const { previa, aceite } = await convidar('rival', a, minhaA, b, minhaB);
    assert.equal(aceite.mission_id, minhaB);
    assert.deepEqual(Object.keys(previa).sort(), ['expires_at', 'kind', 'owner_name', 'title']);
    assert.equal(await linhasDoPar(minhaA), 2);
    await registrar(a, minhaA);
    await registrar(b, minhaB);
    for (const [eu, minha, outro] of [[a, minhaA, b], [b, minhaB, a]]) {
      assert.deepEqual(await telaDoRival(minha, eu, outro), { [`falso${eu}`]: 10, [`falso${outro}`]: 10 });
    }
    await negadoAoRival(minhaA, 'A', b);
    await negadoAoRival(minhaB, 'B', a);
    await donoRecebeTudo(minhaA, 'A', a);
    await donoRecebeTudo(minhaB, 'B', b);
    assert.equal((await call('GET', `/api/missions/${minhaA}`, estranho)).status, 404);
    assert.equal((await call('GET', `/api/missions/${minhaA}`)).status, 401);
    await semHoraDoOutro([a, minhaA], [b, minhaB]);
    // Depois de concluída, o par continua: a regra também.
    await q("UPDATE missions SET status = 'completed' WHERE id = $1", [minhaA]);
    await negadoAoRival(minhaA, 'A', b);
  });

  await t.test('Rival por convite, missão nova com o mesmo desafio', async () => {
    const [a, b] = [await pessoa(), await pessoa()];
    const id = (await criar(a, 'C')).mission.id;
    const { aceite } = await convidar('rival', a, id, b);
    assert.notEqual(aceite.mission_id, id);
    assert.equal(await linhasDoPar(id), 2);
    // Copiados para a missão da própria pessoa: só o título e o mínimo.
    const minha = (await call('GET', `/api/missions/${aceite.mission_id}`, b)).body;
    assert.deepEqual(vistos(minha, 'C'), ['daily_minimum', 'title']);
    // Na missão do outro, nada (textos novos, para não confundir com a cópia).
    await q("UPDATE missions SET title = 'title~Z', daily_minimum = 'daily_minimum~Z', why_it_matters = 'why_it_matters~Z', subject = 'subject~Z' WHERE id = $1", [id]);
    await negadoAoRival(id, 'Z', b);
    await registrar(a, id);
    await registrar(b, aceite.mission_id);
    await telaDoRival(aceite.mission_id, b, a);
  });

  await t.test('Rival por busca (mission_matches)', async () => {
    const [a, b] = [await pessoa(), await pessoa()];
    const minhaA = (await criar(a, 'D', 'rival')).mission.id;
    const achado = await criar(b, 'E', 'rival');
    assert.equal(achado.matched, true);
    assert.deepEqual(vistos(achado, 'D'), []);
    const minhaB = achado.mission.id;
    assert.equal(await linhasDoPar(minhaA), 2);
    await registrar(a, minhaA);
    await registrar(b, minhaB);
    await telaDoRival(minhaA, a, b);
    await telaDoRival(minhaB, b, a);
    await negadoAoRival(minhaA, 'D', b);
    await negadoAoRival(minhaB, 'E', a);
    await donoRecebeTudo(minhaA, 'D', a);
  });

  await t.test('Rival antigo, uma linha só: nada do contrato, e os dois registram o dia', async () => {
    const [a, b] = [await pessoa(), await pessoa()];
    const id = (await criar(a, 'F')).mission.id;
    await q("UPDATE missions SET mode = 'rival', partner_id = $2, pair_started_at = NOW() WHERE id = $1", [id, b]);
    assert.equal(await linhasDoPar(id), 1);
    await registrar(a, id);
    await registrar(b, id);
    const r = await negadoAoRival(id, 'F', b);
    assert.equal(r['GET /api/missions'].body.length, 1);
    assert.equal(r['GET /api/missions/:id'].body.day, 1);
    assert.equal(r['GET /api/checkins/:id/streak'].body.today_done, true);
    assert.deepEqual(r['GET /api/checkins/:id/score'].body.points, { [`falso${a}`]: 10, [`falso${b}`]: 10 });
    await donoRecebeTudo(id, 'F', a);
    // A sugestão de comunidade (do dia 15 em diante) não conta a categoria.
    await q("INSERT INTO communities (name, slug, category) VALUES ('Falsa', 'falsa', 'habito')");
    await q("UPDATE missions SET started_at = NOW() - INTERVAL '15 days' WHERE id = $1", [id]);
    await q(`INSERT INTO checkins (mission_id, user_id, day_number, completed)
             SELECT $1, u, d, TRUE FROM unnest($2::int[]) u, generate_series(2, 15) d`, [id, [a, b]]);
    assert.equal((await call('GET', `/api/communities/smart-suggest/${id}`, a)).body.community.slug, 'falsa');
    assert.equal((await call('GET', `/api/communities/smart-suggest/${id}`, b)).body.reason, 'no_community');
  });

  await t.test('Duo, por convite e por busca: o parceiro vê a missão, sem o que é só do dono', async () => {
    const [a, b, c, d] = [await pessoa(), await pessoa(), await pessoa(), await pessoa()];
    const porConvite = (await criar(a, 'G')).mission.id;
    const { previa } = await convidar('duo', a, porConvite, b);
    assert.equal(previa.category, 'habito');
    const porBusca = (await criar(c, 'H', 'parceiro')).mission.id;
    assert.equal((await criar(d, 'I', 'parceiro')).matched, true);
    assert.equal(await linhasDoPar(porConvite), 1);
    assert.equal(await linhasDoPar(porBusca), 2);
    for (const [id, letra, dono, par] of [[porConvite, 'G', a, b], [porBusca, 'H', c, d]]) {
      await registrar(dono, id);
      await q("UPDATE checkins SET note = $2, relapse = TRUE WHERE mission_id = $1", [id, `note~${letra}`]);
      await q("UPDATE missions SET urge_plan = $2 WHERE id = $1", [id, `urge_plan~${letra}`]);
      const r = await tudo(id, par);
      for (const [rota, resposta] of Object.entries(r)) {
        const v = vistos(resposta, letra);
        for (const campo of [...SO_DO_DONO, 'urge_plan']) assert.ok(!v.includes(campo), `${rota}: ${campo}`);
      }
      assert.ok(!/"relapse":true|"relapse_days":\[1/.test(JSON.stringify(r)));
      const m = r['GET /api/missions/:id'].body;
      for (const campo of ['title', 'daily_minimum', 'why_it_matters']) assert.equal(m[campo], `${campo}~${letra}`);
      assert.ok('direction' in m);
      assert.equal(m.category, 'habito');
      assert.deepEqual(m.mission_weekdays, DIAS);
      assert.deepEqual(r['GET /api/checkins/:id/streak'].body.mission_weekdays, DIAS);
      assert.equal(r['GET /api/communities/recommended/:id'].body.area, 'corpo');
      await donoRecebeTudo(id, letra, dono);
    }
    await registrar(b, porConvite);
    await semHoraDoOutro([a, porConvite], [b, porConvite]);
    const doPar = (await q(`SELECT id FROM missions WHERE user_id = $1`, [d]))[0].id;
    await registrar(d, doPar);
    await semHoraDoOutro([c, porBusca], [d, doPar]);
  });
});
