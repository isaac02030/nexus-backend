// Conta suspensa no Postgres real: o que nega, o que continua, corridas,
// reverter, e o servidor novo com banco sem a 034.
// Pulado sem SUSPENSION_TEST_DATABASE_URL apontando para um banco LOCAL e
// descartável (nexus_suspension_test; o esquema é recriado).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { BLOCKED, BLOCKED_IN_PAIR, ALLOWED } = require('./helpers/suspension-routes');

const dbUrl = process.env.SUSPENSION_TEST_DATABASE_URL || '';
const localTestDb = /\/nexus_suspension_test$/.test(dbUrl) && /@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const psqlFile = (file) => execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
  '-c', 'SET client_min_messages TO warning', '-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });
const MIGRATION = path.join(repoRoot, 'migrations', '034_suspended_at.sql');
const CRISIS = 'quero morrer';

test('Postgres: conta suspensa', {
  skip: localTestDb ? false : 'Defina SUSPENSION_TEST_DATABASE_URL para um Postgres local descartável (nexus_suspension_test).',
  timeout: 120000
}, async (t) => {
  const { Client } = require('pg');
  const admin = new Client({ connectionString: dbUrl });
  await admin.connect();
  t.after(async () => { try { await admin.end(); } catch (_) { /* nada */ } });
  const q = async (sql, p) => (await admin.query(sql, p)).rows;
  await q('DROP SCHEMA IF EXISTS public CASCADE');
  await q('CREATE SCHEMA public');
  // O papel do app é aplicado ANTES da 034, para provar que ela funciona assim.
  const files = fs.readdirSync(path.join(repoRoot, 'migrations')).filter((n) => /^\d{3}_.*\.sql$/.test(n)).sort();
  for (const f of files.filter((n) => n < '034')) psqlFile(path.join(repoRoot, 'migrations', f));
  psqlFile(path.join(repoRoot, 'scripts', 'sql', 'papel-do-app.sql'));

  const appUrl = new URL(dbUrl);
  appUrl.username = 'nexus_app';
  appUrl.password = '';
  process.env.DATABASE_URL = appUrl.toString();
  process.env.DATABASE_SSL = 'disable';
  process.env.JWT_SECRET = 'teste-apenas-local';
  process.env.NODE_ENV = 'test';
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.RESEND_API_KEY;
  const jwt = require('jsonwebtoken');
  const bcrypt = require('bcryptjs');
  const app = require('../server');
  const { db } = require('../lib/db');
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });

  // 1 é a equipe; S será suspensa; P é a dupla de S; O é outra pessoa.
  const [S, P, O] = [2041, 2042, 2043];
  const hash = await bcrypt.hash('senha-de-teste', 4);
  for (const id of [1, S, P, O]) {
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at, trail_shape)
             VALUES ($1, $2, $3, $4, NOW(), NULL)`, [id, `apelido${id}`, `falso${id}@exemplo.test`, hash]);
  }
  const mission = async (user, cols = {}) => {
    const row = { user_id: user, title: 'Ler', category: 'estudo', level: 'iniciante', status: 'active', mode: 'solo',
      area: 'mente', duration_days: 30, proof_mode: 'self_report', ...cols };
    const keys = Object.keys(row);
    return (await q(`INSERT INTO missions (${keys}, started_at, ends_at)
      VALUES (${keys.map((_, i) => `$${i + 1}`)}, NOW() - INTERVAL '10 days', NOW() + INTERVAL '20 days') RETURNING id`,
    Object.values(row)))[0].id;
  };
  const duo = await mission(S, { mode: 'parceiro', partner_id: P });
  await q(`UPDATE missions SET pair_started_at = NOW() - INTERVAL '10 days' WHERE id = $1`, [duo]);
  const solo = await mission(S, { match_preference: 'parceiro' });
  const oMission = await mission(O, { match_preference: 'parceiro' });
  for (const [m, u] of [[duo, S], [oMission, O]]) {
    await q(`INSERT INTO checkins (mission_id, user_id, day_number, completed)
             SELECT $1, $2, d, true FROM generate_series(1, 7) d`, [m, u]);
  }
  for (const u of [S, O]) await mission(u, { status: 'completed' });
  const doneDuo = await mission(S, { status: 'completed', partner_id: P });
  const community = (await q(`SELECT id FROM communities WHERE slug = 'leitura'`))[0].id;
  // S entrou primeiro: seria a 1.ª do ranking.
  for (const [u, days] of [[S, 5], [O, 3]]) {
    await q(`INSERT INTO community_members (community_id, user_id, rank, missions_done, created_at)
             VALUES ($1, $2, '', 1, NOW() - $3::int * INTERVAL '1 day')`, [community, u, days]);
  }
  const post = async (u, text) => (await q('INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [community, u, text]))[0].id;
  const comment = async (p, u, text) => (await q('INSERT INTO community_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [p, u, text]))[0].id;
  const oPost = await post(O, 'Post de outra pessoa');
  const oComment = await comment(oPost, O, 'Comentário de outra pessoa');
  const sPost = await post(S, 'Post antigo');
  const sComment = await comment(oPost, S, 'Comentário antigo');
  const adminPost = await post(1, 'Post da equipe');
  const sMessage = (await q('INSERT INTO messages (mission_id, sender_id, content) VALUES ($1, $2, $3) RETURNING id', [duo, S, 'Mensagem antiga']))[0].id;
  await q(`INSERT INTO community_post_supports (post_id, user_id) VALUES ($1, $2)`, [sPost, O]);
  const marathon = (await q(`INSERT INTO community_missions (community_id, title, description, mode, scope, duration_days,
      max_participants, created_by, start_day, starts_at, ends_at, status)
    VALUES ($1, 'Maratona', 'Ler', 'maratona', 'comunidade', 10, 50, $2, (NOW() AT TIME ZONE 'Europe/Lisbon')::date, NOW(), NOW() + INTERVAL '10 days', 'open')
    RETURNING id`, [community, O]))[0].id;

  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const call = async (method, p, user, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(user ? { Authorization: `Bearer ${jwt.sign({ userId: user, pv: 0 }, process.env.JWT_SECRET)}` } : {})
      },
      body: method === 'GET' ? undefined : JSON.stringify(body || {})
    });
    return { status: r.status, body: await r.json() };
  };
  const suspended = (r) => r.status === 403 && r.body.code === 'account_suspended';
  const ADM = '/api/users/admin/suspensions';
  const suspend = (kind, id, who = 1) => call('POST', ADM, who, { kind, id, rule: 1 });

  // ---------- Servidor novo, banco SEM a 034 ----------
  assert.equal((await call('POST', '/api/users/login', null, { email: `falso${S}@exemplo.test`, password: 'senha-de-teste' })).status, 200);
  assert.equal((await call('GET', '/api/users/me', S)).status, 200);
  assert.equal((await call('GET', '/api/communities/leitura', S)).body.ranking.top.length, 2);
  assert.equal((await call('POST', '/api/communities/leitura/posts', S, { content: 'Antes da migração' })).status, 201);
  for (const [m, p, b] of [['POST', ADM, { kind: 'message_report', id: 1, rule: 1 }], ['GET', ADM], ['DELETE', `${ADM}/AAAA-BBBB-CCCC`]]) {
    const r = await call(m, p, 1, b);
    assert.ok(m === 'POST' ? r.status === 404 : r.status === 503, `${m} sem a 034: ${r.status}`);
  }
  await q(`INSERT INTO message_reports (message_id, reporter_id, reason) VALUES ($1, $2, 'ofensa')`, [sMessage, P]);
  const report = (await q('SELECT id FROM message_reports'))[0].id;
  assert.equal((await suspend('message_report', report)).status, 503);

  // A 034 duas vezes, sem reaplicar o papel do app.
  psqlFile(MIGRATION);
  psqlFile(MIGRATION);
  assert.equal((await suspend('message_report', report)).body.error, 'Esta ação ainda não está disponível: falta aplicar a migração 036.');
  assert.equal((await q('SELECT COUNT(*)::int n FROM users WHERE suspended_at IS NOT NULL'))[0].n, 0, 'sem a 036, nada muda');
  psqlFile(path.join(repoRoot, 'migrations', '036_moderation_decisions.sql'));
  assert.equal((await q(`SELECT COUNT(*)::int n FROM schema_migrations WHERE version = '034_suspended_at'`))[0].n, 1);
  assert.equal((await q('SELECT COUNT(*)::int n FROM users WHERE suspended_at IS NOT NULL'))[0].n, 0);
  await q(`DELETE FROM community_posts WHERE content = 'Antes da migração'`);

  // ---------- Só a equipe, só item denunciado, nunca a conta 1 ----------
  for (const [m, p] of [['POST', ADM], ['GET', ADM], ['DELETE', `${ADM}/AAAA-BBBB-CCCC`]]) {
    assert.equal((await call(m, p, null)).status, 401);
    for (const who of [S, O]) assert.equal((await call(m, p, who, { kind: 'message_report', id: report })).status, 403);
  }
  assert.equal((await suspend('post', sPost)).status, 404, 'post sem denúncia');
  assert.equal((await suspend('comment', sComment)).status, 404, 'comentário sem denúncia');
  for (const kind of ['user', '__proto__', 'constructor', undefined]) assert.equal((await suspend(kind, S)).status, 400);
  for (const id of [0, -1, 'x', 999999, 1.5, 99999999999, null]) assert.equal((await suspend('post', id)).status, 404);
  for (const [p, c] of [[adminPost, null], [sPost, null], [oPost, sComment]]) {
    const table = c ? 'community_comment_reports (comment_id' : 'community_post_reports (post_id';
    await q(`INSERT INTO ${table}, reporter_id, reason) VALUES ($1, $2, 'spam')`, [c || p, O]);
  }
  const own = await suspend('post', adminPost);
  assert.deepEqual([own.status, own.body.code], [403, 'admin_account']);
  assert.equal((await q('SELECT COUNT(*)::int n FROM users WHERE suspended_at IS NOT NULL'))[0].n, 0);

  // Os três tipos acham a mesma conta; nenhuma resposta diz quem é.
  let reference = null;
  for (const [kind, id] of [['post', sPost], ['comment', sComment], ['message_report', report]]) {
    const r = await suspend(kind, String(id));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.already, false);
    assert.deepEqual(Object.keys(r.body).sort(), ['already', 'reference', 'suspended', 'suspended_at']);
    assert.equal(r.body.reference, reference || r.body.reference);
    reference = r.body.reference;
    const again = await suspend(kind, id);
    assert.deepEqual([again.body.already, again.body.suspended_at], [true, r.body.suspended_at]);
    const list = await call('GET', ADM, 1);
    assert.deepEqual(list.body, { suspensions: [{ reference, suspended_at: r.body.suspended_at }] });
    assert.doesNotMatch(JSON.stringify([r.body, list.body]), /apelido|falso|"(id|user_id|author_id|username)"/);
    assert.deepEqual((await q('SELECT id FROM users WHERE suspended_at IS NOT NULL')).map((u) => u.id), [S]);
    assert.deepEqual((await call('DELETE', `${ADM}/${reference.toLowerCase()}`, 1)).body, { reverted: true, reference });
    assert.equal((await call('DELETE', `${ADM}/${reference}`, 1)).status, 404);
  }
  const setSuspended = (on) => q(`UPDATE users SET suspended_at = ${on ? 'NOW()' : 'NULL'} WHERE id = $1`, [S]);

  // ---------- Toda escrita que os outros veem ----------
  const invite = (await call('POST', '/api/invites', S, { mission_id: solo, kind: 'duo' })).body.token;
  assert.ok(invite);
  const oInvite = (await call('POST', '/api/invites', O, { mission_id: oMission, kind: 'duo' })).body.token;
  const url = (route) => route.split(' ')[1].replace(':slug', 'leitura').replace(':postId', oPost)
    .replace(':commentId', oComment).replace(':missionId', route.includes('community-missions') ? marathon : duo)
    .replace(':id', route.includes('/match') ? solo : duo);
  const bodyOf = (route, body) => {
    const b = { ...body };
    if (route.includes('messages')) b.mission_id = duo;
    if (route.includes('invites/ ') || route === 'POST /api/invites/') b.mission_id = solo;
    if (route.includes('porta-aberta')) b.mission_id = doneDuo;
    if (b.token) b.token = oInvite;
    return b;
  };
  const TABLES = ['community_posts', 'community_comments', 'community_post_supports', 'community_comment_supports',
    'community_members', 'communities', 'community_missions', 'community_mission_participants', 'messages', 'mission_invites',
    'missions', 'mission_matches', 'duo_assistant_notes', 'users', 'notification_log'];
  const snapshot = async () => {
    const out = {};
    for (const table of TABLES) out[table] = (await q(`SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) h FROM ${table} x`))[0].h;
    return out;
  };
  const blocked = { ...BLOCKED, ...BLOCKED_IN_PAIR };

  await setSuspended(true);
  const before = await snapshot();
  for (const [route, body] of Object.entries(blocked)) {
    const r = await call(route.split(' ')[0], url(route), S, bodyOf(route, body));
    assert.ok(suspended(r), `${route}: ${r.status} ${JSON.stringify(r.body)}`);
    assert.ok(r.body.error.includes(reference) && r.body.error.includes('nexusatendimento10@gmail.com'));
  }
  assert.deepEqual(await snapshot(), before, 'nada pode ser gravado');

  // As que continuam nunca respondem com a suspensão (ids que não existem).
  for (const route of ALLOWED) {
    const p = route.split(' ')[1].replace(':slug', 'nao-existe').replace(/:\w+/g, '999999');
    const r = await call(route.split(' ')[0], p, S, {});
    assert.notEqual(r.body.code, 'account_suspended', route);
    assert.ok(r.status !== 500, `${route}: 500`);
  }
  await setSuspended(true);

  // Crise vem antes: ajuda, não 403. Nada gravado além da pausa dos avisos.
  for (const [route, field] of [
    ['POST /api/communities/:slug/posts', 'content'], ['POST /api/communities/:slug/posts/:postId/comments', 'content'],
    ['POST /api/communities/', 'name'], ['POST /api/community-missions/:slug', 'title'], ['POST /api/messages/', 'content'],
    ['POST /api/assistant/duo/:missionId/ask', 'question'], ['POST /api/missions/:id/direction', 'daily_minimum']
  ]) {
    const r = await call('POST', url(route), S, { ...bodyOf(route, blocked[route]), [field]: CRISIS });
    assert.deepEqual([r.status, r.body.crisis], [200, true], `${route}: ${JSON.stringify(r.body)}`);
  }
  // Nome e contato: o texto nunca foi filtrado para quem não está suspenso.
  const quiet = await snapshot();
  for (const [route, field] of [['PUT /api/users/profile', 'username'], ['POST /api/porta-aberta/', 'contact']]) {
    await q('UPDATE users SET reminders_paused_until = NULL');
    const r = await call(route.split(' ')[0], url(route), S, { ...bodyOf(route, blocked[route]), [field]: CRISIS });
    assert.deepEqual([r.status, r.body.crisis, r.body.saved], [200, true, false], `${route}: ${JSON.stringify(r.body)}`);
    assert.doesNotMatch(JSON.stringify(r.body), /suspen|quero morrer/);
    assert.equal((await q('SELECT reminders_paused_until > NOW() AS p FROM users WHERE id = $1', [S]))[0].p, true);
    assert.ok(suspended(await call(route.split(' ')[0], url(route), S, { ...bodyOf(route, blocked[route]), [field]: 'x'.repeat(3000) })));
  }
  await q('UPDATE users SET reminders_paused_until = NULL');
  const after = await snapshot();
  for (const table of TABLES.filter((x) => x !== 'users')) assert.equal(after[table], quiet[table], `crise: ${table}`);
  assert.equal((await q('SELECT username FROM users WHERE id = $1', [S]))[0].username, `apelido${S}`);

  // ---------- O que continua, de verdade ----------
  const login = await call('POST', '/api/users/login', null, { email: `falso${S}@exemplo.test`, password: 'senha-de-teste' });
  assert.equal(login.status, 200);
  const me = (await call('GET', '/api/users/me', S)).body.user;
  assert.deepEqual([me.suspension.code, me.suspension.reference], ['account_suspended', reference]);
  assert.equal((await call('GET', '/api/users/me', O)).body.user.suspension, undefined);

  // Registro do dia na dupla: conta para os dois; o texto só a autora vê.
  assert.equal((await call('POST', '/api/users/me/note-consent', S, { consent: true })).status, 200);
  const day = await call('POST', '/api/checkins', S, { mission_id: duo, note: 'Frase só minha' });
  assert.equal(day.status, 201, JSON.stringify(day.body));
  const seen = (await call('GET', `/api/checkins/${duo}`, P)).body;
  assert.equal(seen.progress[S].checkins.length, 8);
  assert.doesNotMatch(JSON.stringify(seen), /Frase só minha|note/);
  assert.match(JSON.stringify((await call('GET', `/api/checkins/${duo}`, S)).body), /Frase só minha/);
  // Registro com crise: a ajuda.
  assert.equal((await call('POST', '/api/checkins', S, { mission_id: solo, note: CRISIS })).body.crisis, true);

  // Sozinha, a troca da própria missão continua; confirmar a idade também.
  assert.equal((await call('POST', `/api/missions/${solo}/direction`, S, { direction: 'menos' })).status, 200);
  await q('UPDATE users SET adult_confirmed_at = NULL WHERE id = $1', [S]);
  const age = await call('PUT', '/api/users/profile', S, { username: `apelido${S}`, birth_date: '1990-01-01' });
  assert.deepEqual([age.status, age.body.user.adult_confirmed], [200, true]);
  assert.equal((await call('POST', '/api/communities/leitura/posts/' + oPost + '/report', S, { reason: 'spam' })).status, 201);
  assert.equal((await call('POST', `/api/communities/leitura/posts/${oPost}/block`, S)).body.blocked, true);
  await q('DELETE FROM user_blocks');
  assert.equal((await call('DELETE', '/api/notifications/subscribe', S, { endpoint: 'https://exemplo.test/x' })).status, 200);
  const alone = await call('POST', '/api/missions', S, { title: 'Nova', category: 'estudo' });
  assert.equal(alone.status, 201, JSON.stringify(alone.body));

  // ---------- Some do ranking e dos destaques; posts antigos ficam ----------
  const page = (await call('GET', '/api/communities/leitura', O)).body;
  assert.deepEqual(page.ranking.top.map((x) => [x.position, x.username]), [[1, `apelido${O}`]]);
  assert.equal((await call('GET', '/api/communities/leitura/ranking', S)).body.me, null);
  assert.ok(page.posts.some((x) => x.id === sPost));
  assert.deepEqual((await call('GET', '/api/communities/leitura/highlights', O)).body.highlights, []);

  // Convite aberto por quem foi suspenso: como cancelado, sem dizer por quê.
  for (const p of ['preview', 'accept']) {
    const r = await call('POST', `/api/invites/${p}`, O, { token: invite });
    assert.equal(r.status, 410);
    assert.doesNotMatch(JSON.stringify(r.body), /suspen/i);
  }
  // Não vira par de ninguém, nem com o pareamento automático ligado.
  const { tryMatchMission } = require('../routes/missions');
  await q(`UPDATE missions SET direction = NULL, direction_switched_at = NULL WHERE id = $1`, [solo]);
  const oRow = (await q('SELECT * FROM missions WHERE id = $1', [oMission]))[0];
  assert.equal(await tryMatchMission(oRow, O, db), null);

  // ---------- Reverter: tudo volta ----------
  assert.equal((await call('DELETE', `${ADM}/${reference}`, 1)).status, 200);
  assert.deepEqual((await call('GET', ADM, 1)).body, { suspensions: [] });
  assert.equal((await call('GET', '/api/communities/leitura', O)).body.ranking.top[0].username, `apelido${S}`);
  assert.equal((await call('GET', '/api/communities/leitura/highlights', O)).body.highlights.length, 1);
  assert.equal((await call('POST', '/api/invites/preview', O, { token: invite })).status, 200);
  const expected = {
    // Já é membro; já está em par; o pareamento está desligado; sem aceite da IA; dias sem folga.
    'POST /api/communities/:slug/join': 200, 'POST /api/invites/accept': 409, 'POST /api/missions/:id/match': 200,
    'POST /api/assistant/duo/:missionId/ask': 403, 'POST /api/porta-aberta/': 200, 'PUT /api/users/profile': 200,
    'PUT /api/users/me/avatar': 200, 'POST /api/missions/:id/direction': 200, 'POST /api/missions/:id/weekdays': 409
  };
  for (const [route, body] of Object.entries(blocked)) {
    const r = await call(route.split(' ')[0], url(route), S, bodyOf(route, body));
    assert.ok(!suspended(r), route);
    assert.equal(r.status, expected[route] || 201, `${route}: ${JSON.stringify(r.body)}`);
  }

  // ---------- Corridas ----------
  const waitFor = async (event) => {
    for (let i = 0; i < 300; i += 1) {
      const n = (await q(`SELECT COUNT(*)::int n FROM pg_stat_activity
        WHERE datname = current_database() AND (wait_event = $1 OR wait_event_type = $1)`, [event]))[0].n;
      if (n) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`ninguém chegou a esperar por ${event}`);
  };
  // A suspensão está sendo gravada: o pedido já passou pelo login, espera e é negado.
  await q('DELETE FROM communities WHERE created_by = $1', [S]);
  await q('DELETE FROM community_missions WHERE created_by = $1', [S]);
  for (const route of ['POST /api/communities/:slug/posts', 'POST /api/communities/:slug/posts/:postId/comments',
    'POST /api/messages/', 'POST /api/communities/', 'POST /api/community-missions/:slug', 'POST /api/invites/accept',
    'PUT /api/users/profile']) {
    await setSuspended(false);
    const start = await snapshot();
    await q('BEGIN');
    await setSuspended(true);
    const body = { ...bodyOf(route, blocked[route]), ...(blocked[route].username ? { username: 'outro_nome' } : {}) };
    const inFlight = call(route.split(' ')[0], url(route), S, body);
    await waitFor('Lock');
    await q('COMMIT');
    const r = await inFlight;
    assert.ok(suspended(r), `corrida ${route}: ${r.status} ${JSON.stringify(r.body)}`);
    const end = await snapshot();
    for (const table of TABLES.filter((x) => x !== 'users')) assert.equal(end[table], start[table], `corrida ${route}: ${table}`);
    assert.notEqual((await q('SELECT username FROM users WHERE id = $1', [S]))[0].username, 'outro_nome');
  }
  // Suspensa enquanto o Grande Irmão responde: a nota não chega à dupla.
  await setSuspended(false);
  assert.equal((await call('POST', `/api/assistant/duo/${duo}/consent`, S, { consent: true })).status, 200);
  const assistant = require('../routes/assistant');
  const realModel = assistant.callModel;
  process.env.ANTHROPIC_API_KEY = 'falsa';
  const ask = (during) => {
    assistant.callModel = async () => { await during(); return { text: 'Comece por uma página.', model: 'falso' }; };
    return call('POST', `/api/assistant/duo/${duo}/ask`, S, { question: 'Como começar hoje?' });
  };
  try {
    assert.ok(suspended(await ask(() => setSuspended(true))));
    assert.equal((await q('SELECT COUNT(*)::int n FROM duo_assistant_notes'))[0].n, 0);
    await setSuspended(false);
    assert.equal((await ask(async () => {})).body.saved, true);
  } finally {
    assistant.callModel = realModel;
    delete process.env.ANTHROPIC_API_KEY;
  }

  // O post está sendo gravado: a suspensão espera, o post entra inteiro e o próximo é negado.
  await setSuspended(false);
  await q('DELETE FROM community_posts WHERE user_id = $1 AND id <> $2', [S, sPost]);
  await q(`CREATE FUNCTION devagar() RETURNS trigger LANGUAGE plpgsql AS
    $f$ BEGIN IF NEW.content = 'devagar' THEN PERFORM pg_sleep(1); END IF; RETURN NEW; END $f$`);
  await q('CREATE TRIGGER devagar BEFORE INSERT ON community_posts FOR EACH ROW EXECUTE FUNCTION devagar()');
  const order = [];
  const slow = call('POST', '/api/communities/leitura/posts', S, { content: 'devagar' }).then((r) => { order.push('post'); return r; });
  await waitFor('PgSleep');
  const susp = await suspend('message_report', report).then((r) => { order.push('suspensão'); return r; });
  assert.deepEqual([(await slow).status, susp.status], [201, 200]);
  assert.ok(suspended(await call('POST', '/api/communities/leitura/posts', S, { content: 'depois' })));
  // Duas suspensões juntas: uma grava, a outra diz que já estava.
  await setSuspended(false);
  const both = await Promise.all([suspend('message_report', report), suspend('message_report', report)]);
  assert.deepEqual(both.map((r) => r.body.already).sort(), [false, true]);

  // Suspensa, tira o próprio apoio e sai da comunidade.
  assert.equal((await call('DELETE', `/api/communities/leitura/posts/${oPost}/support`, S)).body.removed, true);
  assert.equal((await call('DELETE', '/api/communities/leitura/members/me', S)).body.left, true);

  // Dupla: a pessoa suspensa ainda sai do par e bloqueia no chat.
  assert.equal((await call('POST', `/api/messages/${duo}/block`, S)).status, 200);

  // Excluir a conta suspensa: funciona e some da lista.
  assert.equal((await call('DELETE', '/api/users/me', S, { password: 'senha-de-teste' })).body.deleted, true);
  assert.deepEqual((await call('GET', ADM, 1)).body, { suspensions: [] });
  assert.equal((await suspend('message_report', report)).status, 404);
});
