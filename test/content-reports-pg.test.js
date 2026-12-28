// Denunciar maratona e comunidade no Postgres real: negados, esconder, fila,
// quem já está dentro, corridas, excluir conta e o servidor novo sem a 035.
// Pulado sem CONTENT_REPORTS_TEST_DATABASE_URL apontando para um banco LOCAL e
// descartável (nexus_content_reports_test; o esquema é recriado).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.CONTENT_REPORTS_TEST_DATABASE_URL || '';
const localTestDb = /\/nexus_content_reports_test$/.test(dbUrl) && /@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const psqlFile = (file) => execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
  '-c', 'SET client_min_messages TO warning', '-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });
const MIGRATION = path.join(repoRoot, 'migrations', '035_content_reports.sql');
const CRISIS = 'quero morrer';

test('Postgres: denunciar maratona e comunidade', {
  skip: localTestDb ? false : 'Defina CONTENT_REPORTS_TEST_DATABASE_URL para um Postgres local descartável (nexus_content_reports_test).',
  timeout: 120000
}, async (t) => {
  const { Client } = require('pg');
  const admin = new Client({ connectionString: dbUrl });
  await admin.connect();
  t.after(async () => { try { await admin.end(); } catch (_) { /* nada */ } });
  const q = async (sql, p) => (await admin.query(sql, p)).rows;
  await q('DROP SCHEMA IF EXISTS public CASCADE');
  await q('CREATE SCHEMA public');
  // O papel do app vem ANTES da 035: a tabela nova já nasce com a permissão.
  const files = fs.readdirSync(path.join(repoRoot, 'migrations')).filter((n) => /^\d{3}_.*\.sql$/.test(n)).sort();
  for (const f of files.filter((n) => n < '035')) psqlFile(path.join(repoRoot, 'migrations', f));
  psqlFile(path.join(repoRoot, 'scripts', 'sql', 'papel-do-app.sql'));

  const appUrl = new URL(dbUrl);
  appUrl.username = 'nexus_app';
  appUrl.password = '';
  Object.assign(process.env, { DATABASE_URL: appUrl.toString(), DATABASE_SSL: 'disable', JWT_SECRET: 'teste-apenas-local', NODE_ENV: 'test' });
  // O aviso à equipe: só conta os envios, nada sai do teste.
  Object.assign(process.env, { MODERATION_ALERT_EMAIL: 'equipe@exemplo.test', RESEND_API_KEY: 'falsa', EMAIL_FROM: 'Nexus <nexus@exemplo.test>' });
  const mails = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (!String(url).includes('resend.com')) return realFetch(url, options);
    mails.push(String(options.body));
    return new Response('{"id":"x"}', { status: 200 });
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const jwt = require('jsonwebtoken');
  const bcrypt = require('bcryptjs');
  const app = require('../server');
  const { db } = require('../lib/db');
  const { resetReportNotice } = require('../lib/report-notice');
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });

  // 1 é a equipe; C criou; A, B e D têm os 7 dias na área; N não tem.
  const [C, A, B, D, N, K] = [3051, 3052, 3053, 3054, 3055, 3056];
  const hash = await bcrypt.hash('senha-de-teste', 4);
  for (const id of [1, C, A, B, D, N, K]) {
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES ($1, $2, $3, $4, $5)`,
      [id, `apelido${id}`, `falso${id}@exemplo.test`, hash, id === K ? null : new Date()]);
  }
  for (const id of [C, A, B, D]) {
    const m = (await q(`INSERT INTO missions (user_id, title, category, level, status, mode, area, duration_days, proof_mode, started_at, ends_at)
      VALUES ($1, 'Ler', 'estudo', 'iniciante', 'active', 'solo', 'mente', 30, 'self_report', NOW() - INTERVAL '10 days', NOW() + INTERVAL '20 days') RETURNING id`, [id]))[0].id;
    await q('INSERT INTO checkins (mission_id, user_id, day_number, completed) SELECT $1, $2, d, true FROM generate_series(1, 7) d', [m, id]);
  }
  const community = async (slug, by) => (await q(`INSERT INTO communities (name, slug, description, category, area, icon, created_by)
    VALUES ($1, $1, 'Regras', $1, 'mente', '⚡', $2) RETURNING id`, [slug, by]))[0].id;
  const member = (c, u) => q(`INSERT INTO community_members (community_id, user_id, rank) VALUES ($1, $2, '')`, [c, u]);
  const marathon = async (c, by, title = 'Maratona') => (await q(`INSERT INTO community_missions (community_id, title, description, mode, scope, duration_days,
      max_participants, created_by, start_day, starts_at, ends_at, status)
    VALUES ($1, $3, 'Ler', 'maratona', 'comunidade', 10, 50, $2, (NOW() AT TIME ZONE 'Europe/Lisbon')::date, NOW(), NOW() + INTERVAL '10 days', 'open')
    RETURNING id`, [c, by, title]))[0].id;
  const leitura = (await q(`SELECT id FROM communities WHERE slug = 'leitura'`))[0].id;
  const turma = await community('turma', C);
  const daCasa = await community('da-equipe', 1);
  for (const u of [A, B, D]) await member(leitura, u);
  for (const u of [A, B]) await member(turma, u);
  const corrida = await marathon(leitura, C);
  const oficial = await marathon(leitura, 1, 'Da equipe');
  await q('INSERT INTO community_mission_participants (community_mission_id, user_id) VALUES ($1, $2)', [corrida, A]);

  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const call = async (method, p, user, body) => {
    const r = await realFetch(`http://127.0.0.1:${server.address().port}/api${p}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(user ? { Authorization: `Bearer ${jwt.sign({ userId: user, pv: 0 }, process.env.JWT_SECRET)}` } : {})
      },
      body: method === 'GET' ? undefined : JSON.stringify(body || {})
    });
    return { status: r.status, body: await r.json() };
  };
  const report = (user, kind, id, more = {}) => call('POST', '/content-reports', user, { kind, id, reason: 'ofensa', ...more });
  const act = (kind, id, action, body, who = 1) => call('POST', `/content-reports/admin/${kind}/${id}/${action}`, who, { rule: 2, ...body });
  const fila = async () => (await call('GET', '/content-reports/admin', 1)).body;
  const slugs = async (user) => (await call('GET', '/communities', user)).body.map((c) => c.slug);
  const titles = async (user) => (await call('GET', '/community-missions/leitura', user)).body.marathons.map((m) => m.title);
  const count = async () => (await q('SELECT COUNT(*)::int n FROM content_reports'))[0].n;
  const reset = async () => {
    await q('DELETE FROM content_reports');
    await q('UPDATE communities SET hidden_at = NULL, restored_at = NULL');
    await q('UPDATE community_missions SET hidden_at = NULL, restored_at = NULL');
  };

  // ---------- Servidor novo, banco SEM a 035 ----------
  assert.equal((await report(A, 'community', turma)).status, 503);
  const crisisNow = await report(A, 'community', turma, { details: CRISIS });
  assert.deepEqual([crisisNow.status, crisisNow.body.crisis, crisisNow.body.reported], [200, true, false]);
  assert.equal((await call('GET', '/content-reports/admin', 1)).status, 503);
  assert.equal((await act('community', turma, 'hide')).status, 503);
  assert.equal((await call('POST', '/users/admin/suspensions', 1, { kind: 'community', id: turma, rule: 1 })).status, 503);
  assert.ok((await slugs(N)).includes('turma'));
  assert.equal((await call('GET', '/communities/turma', N)).status, 200);
  assert.deepEqual(await titles(N), ['Maratona', 'Da equipe']);
  assert.equal((await call('POST', `/community-missions/leitura/${oficial}/join`, B)).status, 201);
  assert.equal((await call('POST', '/communities/turma/join', D)).status, 200);
  await q(`INSERT INTO users (id, username, email, password) VALUES (3099, 'sai', 'sai@exemplo.test', $1)`, [hash]);
  assert.equal((await call('DELETE', '/users/me', 3099, { password: 'senha-de-teste' })).body.deleted, true);
  await q('DELETE FROM community_members WHERE user_id = $1 AND community_id = $2', [D, turma]);

  // A 035 duas vezes, sem reaplicar o papel do app.
  psqlFile(MIGRATION);
  psqlFile(MIGRATION);
  psqlFile(path.join(repoRoot, 'migrations', '036_moderation_decisions.sql'));
  assert.equal((await q(`SELECT COUNT(*)::int n FROM schema_migrations WHERE version = '035_content_reports'`))[0].n, 1);

  // ---------- Negados ----------
  assert.equal((await report(null, 'community', turma)).status, 401);
  assert.equal((await report(K, 'community', turma)).body.code, 'adult_confirmation_required');
  for (const kind of ['post', '__proto__', 'constructor', 7, undefined]) assert.equal((await report(A, kind, turma)).status, 400);
  for (const id of [0, -1, 'x', 999999, 1.5, 99999999999, null]) assert.equal((await report(A, 'community', id)).status, 404);
  assert.equal((await report(A, 'community', turma, { reason: 'feio' })).status, 400);
  assert.equal((await report(A, 'community', turma, { details: 7 })).status, 400);
  assert.equal((await report(A, 'community', turma, { details: 'x'.repeat(281) })).status, 400);
  for (const [kind, id] of [['community', turma], ['community_mission', corrida]]) {
    assert.equal((await report(C, kind, id)).body.code, 'own_content');
  }
  for (const [kind, id] of [['community', leitura], ['community', daCasa], ['community_mission', oficial]]) {
    assert.equal((await report(A, kind, id)).body.code, 'official', `${kind} ${id}`);
  }
  for (const who of [null, A, C]) {
    const status = who ? 403 : 401;
    assert.equal((await call('GET', '/content-reports/admin', who)).status, status);
    for (const action of ['hide', 'restore']) assert.equal((await act('community', turma, action, {}, who)).status, status);
  }
  assert.equal((await act('community', turma, 'hide')).status, 409, 'só esconde o que foi denunciado');
  for (const [kind, id, action] of [['user', turma, 'hide'], ['community', 999999, 'hide'], ['community', 'x', 'hide'], ['community', turma, 'apagar']]) {
    assert.equal((await act(kind, id, action)).status, 404);
  }
  assert.equal(await count(), 0);
  assert.equal(mails.length, 0);

  // O botão: só onde dá para denunciar. Nada de quem criou sai.
  const seenBy = async (user, slug) => (await call('GET', '/communities', user)).body.find((c) => c.slug === slug);
  assert.deepEqual([(await seenBy(A, 'turma')).can_report, (await seenBy(C, 'turma')).can_report, (await seenBy(A, 'leitura')).can_report,
    (await seenBy(A, 'da-equipe')).can_report], [true, false, false, false]);
  const list = (await call('GET', '/community-missions/leitura', A)).body.marathons;
  assert.deepEqual(list.map((m) => m.can_report), [true, false]);
  assert.equal((await call('GET', `/community-missions/leitura/${corrida}`, C)).body.marathon.can_report, false);
  assert.doesNotMatch(JSON.stringify([await seenBy(A, 'turma'), list, (await call('GET', '/communities/turma', A)).body.community]), /created_by|hidden|restored/);

  // ---------- Regras dos posts, nos dois tipos ----------
  for (const [kind, id, column] of [['community', turma, 'community_id'], ['community_mission', corrida, 'community_mission_id']]) {
    const hidden = async () => (await q(`SELECT hidden_at IS NOT NULL AS h FROM ${kind === 'community' ? 'communities' : 'community_missions'} WHERE id = $1`, [id]))[0].h;
    // Quem não participa: vale para a fila, não esconde, nem com «perigoso».
    resetReportNotice();
    mails.length = 0;
    assert.equal((await report(N, kind, id, { reason: 'perigoso', details: 'Observação do teste' })).status, 201);
    assert.equal(await hidden(), false);
    for (let i = 0; i < 100 && !mails.length; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(mails.length, 1, 'aviso à equipe');
    assert.doesNotMatch(mails[0], /perigoso|Observação|turma|Maratona|apelido/);
    // A comum que vem depois tem a sua própria vez na hora (lib/report-notice.js).
    const again = await report(N, kind, id);
    assert.deepEqual([again.status, again.body.already_reported], [409, true]);
    // Crise na observação: a denúncia vale, o texto não fica.
    const crisis = await report(A, kind, id, { details: CRISIS });
    assert.deepEqual([crisis.status, crisis.body.crisis, crisis.body.reported], [201, true, true]);
    assert.equal((await q(`SELECT details FROM content_reports WHERE reporter_id = $1 AND ${column} = $2`, [A, id]))[0].details, null);
    for (let i = 0; i < 100 && mails.length < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(mails.length, 2, 'o motivo chega ao aviso');
    assert.equal((await report(B, kind, id)).status, 201);
    assert.equal(await hidden(), false, '2 que participam e 1 que não');
    assert.equal((await report(D, kind, id)).status, 201);
    assert.equal(await hidden(), true, '3 pessoas que participam');

    // A fila: o texto denunciado e os motivos; ninguém identificado.
    const item = (await fila())[kind === 'community' ? 'communities' : 'community_missions'];
    assert.equal(item.length, 1);
    assert.deepEqual([item[0].id, item[0].hidden, item[0].report_count, item[0].priority], [id, true, 4, 'alta']);
    assert.ok(item[0].name === 'turma' || item[0].title === 'Maratona');
    assert.doesNotMatch(JSON.stringify(item), /apelido|falso|created_by|reporter|user_id|30[5]\d"?[,}]/);

    // Lista velha não restaura; a certa restaura, e as antigas deixam de contar.
    assert.equal((await act(kind, id, 'restore', { seen_reports: 3 })).status, 409);
    assert.equal((await act(kind, id, 'restore', { seen_reports: 4 })).body.restored, true);
    assert.equal(await hidden(), false);
    assert.deepEqual(await fila(), { communities: [], community_missions: [], people: [] });
    assert.equal((await report(A, kind, id)).status, 409, 'uma por pessoa, mesmo depois');
    await reset();
    // Conferida pela equipe: um «perigoso» novo não esconde, 3 contas novas sim.
    // Vale também quando a equipe só ignorou (item visível).
    for (const first of ['perigoso', 'ofensa']) {
      const table = kind === 'community' ? 'communities' : 'community_missions';
      await q(`UPDATE ${table} SET restored_at = NULL`);
      await q('DELETE FROM content_reports');
      assert.equal((await report(D, kind, id, { reason: first })).status, 201);
      assert.equal(await hidden(), first === 'perigoso');
      assert.equal((await act(kind, id, 'restore', { seen_reports: 1 })).status, 200);
      await q('DELETE FROM content_reports'); // as contas antigas podem ter saído: quem conferiu fica marcado no item
      assert.equal((await report(A, kind, id, { reason: 'perigoso' })).status, 201);
      assert.equal(await hidden(), false, 'depois de conferida, 1 «perigoso» não basta');
      assert.equal((await report(B, kind, id, { reason: 'perigoso' })).status, 201);
      assert.equal(await hidden(), false);
      assert.equal((await report(D, kind, id)).status, 201);
      assert.equal(await hidden(), true, '3 novas de contas diferentes');
      await q(`UPDATE ${table} SET hidden_at = NULL, restored_at = NULL`);
      await q('DELETE FROM content_reports');
    }
    // Conta suspensa: entra na fila, não esconde com «perigoso» nem entra nas 3.
    await q('UPDATE users SET suspended_at = NOW() WHERE id = $1', [D]);
    assert.equal((await report(D, kind, id, { reason: 'perigoso' })).status, 201);
    assert.equal(await hidden(), false, 'suspensa não esconde');
    assert.equal((await fila())[kind === 'community' ? 'communities' : 'community_missions'][0].priority, 'alta');
    for (const u of [A, B]) assert.equal((await report(u, kind, id)).status, 201);
    assert.equal(await hidden(), false, '2 mais a suspensa não somam 3');
    await q('UPDATE users SET suspended_at = NULL');
    await reset();
    // Uma «perigoso» de quem participa esconde; ignorar uma visível; esconder pela equipe.
    assert.equal((await report(A, kind, id, { reason: 'perigoso' })).status, 201);
    assert.equal(await hidden(), true);
    await reset();
    assert.equal((await report(A, kind, id)).status, 201);
    assert.equal((await act(kind, id, 'restore', { seen_reports: 1 })).status, 200);
    assert.equal((await act(kind, id, 'restore')).status, 409);
    assert.equal((await report(B, kind, id)).status, 201);
    assert.equal((await act(kind, id, 'hide')).body.hidden, true);
    assert.equal((await act(kind, id, 'hide')).status, 200);
    assert.equal(await hidden(), true);
    // Suspender a partir do item: acha quem criou, sem dizer quem é.
    const s = await call('POST', '/users/admin/suspensions', 1, { kind, id, rule: 1 });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.doesNotMatch(JSON.stringify(s.body), /apelido|user_id/);
    assert.deepEqual((await q('SELECT id FROM users WHERE suspended_at IS NOT NULL')).map((u) => u.id), [C]);
    await q('UPDATE users SET suspended_at = NULL');
    await reset();
    assert.equal((await call('POST', '/users/admin/suspensions', 1, { kind, id, rule: 1 })).status, 404, 'sem denúncia');
  }

  // A mesma regra da conta suspensa em posts e comentários.
  const alvo = (await q('INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [leitura, C, 'Post de C']))[0].id;
  const alvoC = (await q('INSERT INTO community_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [alvo, C, 'Comentário de C']))[0].id;
  for (const [url, table, row] of [[`/communities/leitura/posts/${alvo}/comments/${alvoC}/report`, 'community_comments', alvoC],
    [`/communities/leitura/posts/${alvo}/report`, 'community_posts', alvo]]) {
    const gone = async () => (await q(`SELECT hidden_at IS NOT NULL AS h FROM ${table} WHERE id = $1`, [row]))[0].h;
    // Uma denúncia de antes da suspensão também deixa de contar.
    assert.equal((await call('POST', url, B, { reason: 'ofensa' })).status, 201);
    await q('UPDATE users SET suspended_at = NOW() WHERE id = ANY($1)', [[B, D]]);
    assert.equal((await call('POST', url, D, { reason: 'perigoso' })).status, 201);
    assert.equal(await gone(), false, `${table}: suspensa não esconde`);
    await q('UPDATE users SET suspended_at = NULL WHERE id = $1', [D]);
    assert.equal((await call('POST', url, A, { reason: 'spam' })).status, 201);
    assert.equal(await gone(), false, `${table}: 2 ativas e 1 suspensa`);
    await q('UPDATE users SET suspended_at = NULL');
  }
  await q('DELETE FROM community_posts WHERE id = $1', [alvo]);

  // ---------- Cotas ----------
  const extra = [];
  for (let i = 0; i < 11; i += 1) extra.push(await community(`extra-${i}`, C));
  for (let i = 0; i < 10; i += 1) {
    assert.equal((await report(A, 'community', extra[i], { reason: 'perigoso' })).status, 201);
  }
  assert.equal((await q('SELECT COUNT(*)::int n FROM communities WHERE hidden_at IS NOT NULL'))[0].n, 3, '3 «perigoso» que escondem por dia');
  assert.equal((await report(A, 'community', extra[0])).status, 409, 'repetida é 409, não cota');
  const over = await report(A, 'community', extra[10]);
  assert.deepEqual([over.status, over.body.code], [429, 'report_limit']);
  assert.equal((await report(A, 'community', extra[10], { details: CRISIS })).body.reported, false);
  assert.equal(await count(), 10);
  await reset();
  await q(`DELETE FROM communities WHERE slug LIKE 'extra-%'`);

  // ---------- Comunidade escondida ----------
  const post = (await q('INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [turma, A, 'Um post']))[0].id;
  const interna = await marathon(turma, C, 'Interna');
  await q('INSERT INTO community_mission_participants (community_mission_id, user_id) VALUES ($1, $2)', [interna, A]);
  await q('UPDATE communities SET hidden_at = NOW() WHERE id = $1', [turma]);
  // D está de fora e poderia entrar: nada responde.
  assert.ok(!(await slugs(D)).includes('turma'));
  assert.doesNotMatch(JSON.stringify((await call('GET', '/communities/suggest/turma', A)).body), /"slug"/);
  const dMission = (await q('SELECT id FROM missions WHERE user_id = $1', [D]))[0].id;
  assert.doesNotMatch(JSON.stringify((await call('GET', `/communities/recommended/${dMission}`, D)).body), /"turma"/);
  await q(`UPDATE missions SET category = 'turma', started_at = NOW() - INTERVAL '20 days' WHERE id = $1`, [dMission]);
  await q('INSERT INTO checkins (mission_id, user_id, day_number, completed) SELECT $1, $2, d, true FROM generate_series(8, 18) d', [dMission, D]);
  assert.equal((await call('GET', `/communities/smart-suggest/${dMission}`, D)).body.reason, 'no_community');
  for (const [m, p, b] of [['GET', ''], ['GET', '/ranking'], ['GET', '/posts'], ['GET', '/highlights'], ['POST', '/join'], ['POST', '/posts', { content: 'Oi' }],
    ['GET', `/posts/${post}/comments`], ['POST', `/posts/${post}/comments`, { content: 'Oi' }], ['POST', `/posts/${post}/support`]]) {
    assert.equal((await call(m, `/communities/turma${p}`, D, b)).status, 404, `${m} ${p}`);
  }
  for (const [m, p] of [['GET', ''], ['GET', `/${interna}`], ['POST', `/${interna}/join`], ['POST', `/${interna}/checkin`]]) {
    assert.equal((await call(m, `/community-missions/turma${p}`, D)).status, 404);
  }
  // Crise vem antes do 404, também sem 18+ e também em campo que a rota não usa.
  for (const [p, b] of [['/posts', { content: CRISIS }], ['/join', { outro: CRISIS }], [`/posts/${post}/comments`, { content: CRISIS }]]) {
    const r = await call('POST', `/communities/turma${p}`, D, b);
    assert.deepEqual([r.status, r.body.crisis], [200, true]);
  }
  // Quem já está dentro (membro ou quem criou) continua, com o aviso.
  for (const u of [A, C]) {
    const c = (await call('GET', '/communities', u)).body.find((x) => x.slug === 'turma');
    assert.equal(c.hidden, true);
    assert.match(c.hidden_message, /escondida/);
    assert.equal((await call('GET', '/communities/turma', u)).body.community.hidden, true);
  }
  assert.equal((await call('POST', `/community-missions/turma/${interna}/checkin`, A)).status, 201, 'a maratona da pessoa continua');
  // Publicar e comentar ficam pausados; ler continua; crise antes da recusa.
  const written = async () => (await q('SELECT (SELECT COUNT(*) FROM community_posts)::int + (SELECT COUNT(*) FROM community_comments)::int AS n'))[0].n;
  const texts = await written();
  for (const p of ['/posts', `/posts/${post}/comments`]) {
    const r = await call('POST', `/communities/turma${p}`, A, { content: 'Texto comum' });
    assert.deepEqual([r.status, r.body.code], [403, 'community_hidden'], p);
    const c = await call('POST', `/communities/turma${p}`, A, { content: CRISIS });
    assert.deepEqual([c.status, c.body.crisis], [200, true], p);
    assert.equal((await call('GET', `/communities/turma${p}`, A)).status, 200);
  }
  assert.equal(await written(), texts);
  // Criar maratona também; entrar numa que já existe e apoiar continuam.
  const nova = { title: 'Nova', description: 'Ler', duration_days: 5 };
  const marathons = async () => (await q('SELECT COUNT(*)::int n FROM community_missions'))[0].n;
  const had = await marathons();
  const paused = await call('POST', '/community-missions/turma', A, nova);
  assert.deepEqual([paused.status, paused.body.code], [403, 'community_hidden']);
  const help = await call('POST', '/community-missions/turma', A, { ...nova, title: CRISIS });
  assert.deepEqual([help.status, help.body.crisis], [200, true]);
  assert.equal(await marathons(), had);
  const open = (await call('GET', '/community-missions/turma', A)).body;
  assert.deepEqual([open.can_create, open.can_join], [false, true]);
  assert.equal((await call('POST', `/community-missions/turma/${interna}/join`, B)).status, 201);
  assert.equal((await call('POST', `/communities/turma/posts/${post}/support`, B)).status, 201);
  const access = (await call('GET', '/communities/turma', A)).body.access;
  assert.deepEqual([access.can_read_forum, access.can_post_forum, access.post_code], [true, false, 'community_hidden']);
  assert.equal((await call('DELETE', '/communities/turma/members/me', B)).body.left, true);
  assert.equal((await call('GET', '/communities/turma', B)).status, 404, 'saiu, não volta');
  await reset();
  assert.equal((await call('POST', '/communities/turma/posts', A, { content: 'Voltou' })).status, 201);
  assert.equal((await call('POST', '/community-missions/turma', A, { ...nova, title: 'Depois' })).status, 201);
  await q('DELETE FROM community_marathon_checkins');

  // ---------- Maratona escondida ----------
  await q('UPDATE community_missions SET hidden_at = NOW() WHERE id = $1', [corrida]);
  assert.deepEqual(await titles(B), ['Da equipe']);
  assert.deepEqual(await titles(A), ['Maratona', 'Da equipe']);
  for (const [m, p] of [['GET', ''], ['POST', '/join'], ['POST', '/checkin']]) {
    assert.equal((await call(m, `/community-missions/leitura/${corrida}${p}`, B)).status, 404);
  }
  const mine = await call('GET', `/community-missions/leitura/${corrida}`, A);
  assert.deepEqual([mine.body.marathon.hidden, mine.body.me.is_participant], [true, true]);
  assert.equal((await call('POST', `/community-missions/leitura/${corrida}/checkin`, A)).status, 201);
  assert.equal((await call('GET', `/community-missions/leitura/${corrida}`, C)).status, 200);
  await reset();

  // ---------- Corridas ----------
  const waitLock = async (n = 1) => {
    for (let i = 0; i < 300; i += 1) {
      const w = (await q(`SELECT COUNT(*)::int n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`))[0].n;
      if (w >= n) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail('ninguém chegou a esperar');
  };
  // Três juntas: as três valem e a comunidade fica escondida.
  assert.deepEqual((await Promise.all([A, B, D].map((u) => report(u, 'community', turma)))).map((r) => r.status), [201, 201, 201]);
  assert.equal((await q('SELECT hidden_at IS NOT NULL AS h FROM communities WHERE id = $1', [turma]))[0].h, true);
  await reset();
  // A mesma pessoa duas vezes juntas: uma vale.
  assert.deepEqual((await Promise.all([1, 2].map(() => report(A, 'community', turma)))).map((r) => r.status).sort(), [201, 409]);

  // Denúncia em curso (o item travado): ignorar espera e não some com a nova.
  await q('BEGIN');
  await q('SELECT id FROM communities WHERE id = $1 FOR NO KEY UPDATE', [turma]);
  const ignoring = act('community', turma, 'restore', { seen_reports: 1 });
  await waitLock();
  await q(`INSERT INTO content_reports (community_id, reporter_id, reason) VALUES ($1, $2, 'spam')`, [turma, B]);
  await q('COMMIT');
  assert.equal((await ignoring).status, 409, 'chegou outra: a equipe lê de novo');
  assert.equal((await fila()).communities[0].report_count, 2);
  // Ignorar em curso: a denúncia espera e entra como nova.
  await q('BEGIN');
  await q('SELECT id FROM communities WHERE id = $1 FOR NO KEY UPDATE', [turma]);
  await q('UPDATE content_reports SET resolved_at = NOW()');
  const reporting = report(D, 'community', turma);
  await waitLock();
  await q('COMMIT');
  assert.equal((await reporting).status, 201);
  assert.equal((await fila()).communities[0].report_count, 1);
  // Entrar na maratona enquanto ela é escondida: espera e recebe 404.
  await q('BEGIN');
  await q('UPDATE community_missions SET hidden_at = NOW() WHERE id = $1', [corrida]);
  const joining = call('POST', `/community-missions/leitura/${corrida}/join`, B);
  await waitLock();
  await q('COMMIT');
  assert.equal((await joining).status, 404);
  assert.equal((await q('SELECT COUNT(*)::int n FROM community_mission_participants WHERE user_id = $1 AND community_mission_id = $2', [B, corrida]))[0].n, 0);
  await reset();

  // Denunciar, ignorar e excluir a conta ao mesmo tempo, muitas vezes: sem
  // impasse, sem 500, e nada de quem saiu fica.
  for (let i = 0; i < 12; i += 1) {
    const X = 3200 + i;
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES ($1, $2, $3, $4, NOW())`, [X, `x${X}`, `x${X}@exemplo.test`, hash]);
    for (const c of [turma, leitura]) await member(c, X);
    await q(`INSERT INTO content_reports (community_id, reporter_id, reason) VALUES ($1, $2, 'spam')`, [turma, X]);
    const all = await Promise.all([
      report(X, 'community_mission', corrida), act('community', turma, 'restore'), act('community_mission', corrida, 'hide'),
      call('DELETE', '/users/me', X, { password: 'senha-de-teste' }), report(B, 'community', turma), act('community', turma, 'hide')
    ]);
    assert.ok(all.every((r) => r.status < 500), JSON.stringify(all.map((r) => [r.status, r.body])));
    assert.equal(all[3].status, 200);
    assert.equal((await q('SELECT COUNT(*)::int n FROM content_reports WHERE reporter_id = $1', [X]))[0].n, 0);
    await q('DELETE FROM content_reports WHERE reporter_id = $1', [B]);
  }
  await reset();

  // Quem criou exclui a conta: o item fica sem autor, na fila, e não há quem suspender.
  assert.equal((await report(A, 'community', turma)).status, 201);
  await q('DELETE FROM community_members WHERE user_id = $1', [C]);
  assert.equal((await call('DELETE', '/users/me', C, { password: 'senha-de-teste' })).body.deleted, true);
  assert.equal((await fila()).communities.length, 1);
  assert.equal((await call('POST', '/users/admin/suspensions', 1, { kind: 'community', id: turma, rule: 1 })).status, 404);
  assert.equal((await report(B, 'community', turma)).status, 201, 'sem autor não é do Nexus');
  // Quem denunciou exclui a conta: a denúncia sai; o escondido continua na fila.
  assert.equal((await act('community', turma, 'hide')).status, 200);
  for (const u of [A, B]) assert.equal((await call('DELETE', '/users/me', u, { password: 'senha-de-teste' })).body.deleted, true);
  assert.equal(await count(), 0);
  assert.deepEqual((await fila()).communities.map((c) => [c.hidden, c.report_count]), [[true, 0]]);
  assert.equal((await act('community', turma, 'restore', { seen_reports: 0 })).status, 200);
});
