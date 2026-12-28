// Denunciar e bloquear PESSOA no Postgres real: por onde ela apareceu, negados,
// fila, suspender, listas de quem bloqueou, corridas e o servidor sem a 035.
// Pulado sem PERSON_REPORTS_TEST_DATABASE_URL apontando para um banco LOCAL e
// descartável (nexus_person_reports_test; o esquema é recriado).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.PERSON_REPORTS_TEST_DATABASE_URL || '';
const localTestDb = /\/nexus_person_reports_test$/.test(dbUrl) && /@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const psqlFile = (file) => execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
  '-c', 'SET client_min_messages TO warning', '-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });
const MIGRATION = path.join(repoRoot, 'migrations', '035_content_reports.sql');
const CRISIS = 'quero morrer';

test('Postgres: denunciar e bloquear pessoa', {
  skip: localTestDb ? false : 'Defina PERSON_REPORTS_TEST_DATABASE_URL para um Postgres local descartável (nexus_person_reports_test).',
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
  const jwt = require('jsonwebtoken');
  const bcrypt = require('bcryptjs');
  const app = require('../server');
  const { db } = require('../lib/db');
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });

  // 1 é a equipe; P é a pessoa; A e B denunciam; Q não tem missão concluída; K sem 18+.
  const [P, A, B, Q, K] = [4051, 4052, 4053, 4054, 4055];
  const hash = await bcrypt.hash('senha-de-teste', 4);
  for (const id of [1, P, A, B, Q, K]) {
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES ($1, $2, $3, $4, $5)`,
      [id, `apelido${id}`, `falso${id}@exemplo.test`, hash, id === K ? null : new Date()]);
  }
  const mission = async (u, status, partner = null) => (await q(`INSERT INTO missions (user_id, partner_id, title, category, level, status, mode, area,
      duration_days, proof_mode, started_at, ends_at, pair_started_at)
    VALUES ($1, $3, 'Ler', 'da-pessoa', 'iniciante', $2, $4, 'mente', 30, 'self_report', NOW() - INTERVAL '20 days', NOW() + INTERVAL '10 days', NOW()) RETURNING id`,
  [u, status, partner, partner ? 'parceiro' : 'solo']))[0].id;
  for (const u of [P, A, B]) await mission(u, 'completed');
  const leitura = (await q(`SELECT id FROM communities WHERE slug = 'leitura'`))[0].id;
  const criar = async (slug, by) => (await q(`INSERT INTO communities (name, slug, category, area, created_by) VALUES ($1, $1, 'da-pessoa', 'mente', $2) RETURNING id`, [slug, by]))[0].id;
  const daPessoa = await criar('da-pessoa', P);
  const daEquipe = await criar('da-equipe', 1);
  const semAutor = await criar('sem-autor', null);
  for (const [c, u] of [[leitura, P], [leitura, A], [leitura, B], [leitura, Q], [daPessoa, P], [daPessoa, B]]) {
    await q(`INSERT INTO community_members (community_id, user_id, rank) VALUES ($1, $2, '')`, [c, u]);
  }
  const maratona = async (by, title) => (await q(`INSERT INTO community_missions (community_id, title, description, mode, scope, duration_days,
      max_participants, created_by, start_day, starts_at, ends_at, status)
    VALUES ($1, $3, 'Ler', 'maratona', 'comunidade', 10, 50, $2, (NOW() AT TIME ZONE 'Europe/Lisbon')::date, NOW(), NOW() + INTERVAL '10 days', 'open')
    RETURNING id`, [leitura, by, title]))[0].id;
  const mPessoa = await maratona(P, 'Da pessoa');
  const mEquipe = await maratona(1, 'Da equipe');
  await q('INSERT INTO community_mission_participants (community_mission_id, user_id) VALUES ($1, $2)', [mPessoa, B]);
  const post = (await q('INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [leitura, P, 'Um post']))[0].id;
  const oculto = (await q('INSERT INTO community_posts (community_id, user_id, content, hidden_at) VALUES ($1, $2, $3, NOW()) RETURNING id', [leitura, P, 'Oculto']))[0].id;
  const comment = (await q('INSERT INTO community_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [post, P, 'Oi']))[0].id;

  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const call = async (method, p, user, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api${p}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(user ? { Authorization: `Bearer ${jwt.sign({ userId: user, pv: 0 }, process.env.JWT_SECRET)}` } : {})
      },
      body: method === 'GET' ? undefined : JSON.stringify(body || {})
    });
    return { status: r.status, body: await r.json() };
  };
  const refOf = async (viewer, who, slug = 'leitura') => (await call('GET', `/communities/${slug}/ranking`, viewer)).body.top
    .find((r) => r.username === `apelido${who}`)?.person_ref;
  const byRanking = async (viewer) => ({ from: 'ranking', community: 'leitura', id: await refOf(viewer, P) });
  const report = (user, where, more = {}) => call('POST', '/content-reports', user, { kind: 'person', reason: 'ofensa', ...where, ...more });
  const block = (user, where) => call('POST', '/content-reports/block', user, where);
  const people = async () => (await call('GET', '/content-reports/admin', 1)).body.people;
  const restore = (id, body, who = 1) => call('POST', `/content-reports/admin/person/${id}/restore`, who, body);
  const reports = async () => (await q('SELECT * FROM content_reports ORDER BY id'));
  const blocks = async () => (await q('SELECT blocker_id, blocked_id FROM user_blocks'));
  const slugs = async (user) => (await call('GET', '/communities', user)).body.map((c) => c.slug);
  const titles = async (user) => (await call('GET', '/community-missions/leitura', user)).body.marathons.map((m) => m.title);

  // ---------- Sem a 035: denunciar 503; bloquear e o ranking funcionam ----------
  assert.equal((await report(A, await byRanking(A))).status, 503);
  assert.equal((await call('POST', '/users/admin/suspensions', 1, { kind: 'person', id: 1, rule: 1 })).status, 503);
  assert.equal((await block(A, await byRanking(A))).body.blocked, true);
  assert.deepEqual(await blocks(), [{ blocker_id: A, blocked_id: P }]);
  await q('DELETE FROM user_blocks');
  psqlFile(MIGRATION);
  psqlFile(path.join(repoRoot, 'migrations', '036_moderation_decisions.sql'));

  // ---------- O código do ranking ----------
  const [refA, refB] = [await refOf(A, P), await refOf(B, P)];
  assert.match(refA, /^[0-9a-f]{24}$/);
  assert.notEqual(refA, refB, 'cada pessoa vê um código diferente');
  assert.equal(await refOf(A, P), refA);
  assert.equal((await call('GET', '/communities/leitura/ranking', A)).body.me.person_ref, undefined);
  const page = (await call('GET', '/communities/leitura', A)).body;
  assert.equal(page.ranking.top.find((r) => r.username === `apelido${P}`).person_ref, refA);
  assert.doesNotMatch(JSON.stringify(page.ranking), /member_id|user_id|405\d[,}]/);

  // ---------- Negados ----------
  const memberId = (await q('SELECT id FROM community_members WHERE user_id = $1 AND community_id = $2', [P, leitura]))[0].id;
  for (const send of [report, block]) {
    assert.equal((await send(null, { from: 'post', id: post })).status, 401);
    assert.equal((await send(K, { from: 'post', id: post })).body.code, 'adult_confirmation_required');
    for (const where of [{}, { id: P }, { from: 'user', id: P }, { from: '__proto__', id: P }, { from: 'post', id: 999999 }, { from: 'post', id: oculto },
      { from: 'comment', id: 'x' }, { from: 'community', id: semAutor }, { from: 'ranking', community: 'leitura', id: memberId },
      { from: 'ranking', community: 'leitura', id: refB }, { from: 'ranking', community: 'da-pessoa', id: refA },
      { from: 'ranking', id: refA }, { from: 'ranking', community: 'leitura', id: 'f'.repeat(24) }]) {
      assert.equal((await send(A, where)).status, 404, JSON.stringify(where));
    }
    for (const where of [{ from: 'post', id: post }, { from: 'comment', id: comment }, { from: 'community', id: daPessoa }, { from: 'community_mission', id: mPessoa }]) {
      assert.equal((await send(P, where)).body.code, 'own_content');
    }
    for (const where of [{ from: 'community', id: leitura }, { from: 'community', id: daEquipe }, { from: 'community_mission', id: mEquipe }]) {
      assert.equal((await send(A, where)).body.code, 'official', JSON.stringify(where));
    }
  }
  assert.deepEqual([await reports(), await blocks()], [[], []]);

  // ---------- Denunciar: cada lugar acha a mesma pessoa ----------
  for (const where of [await byRanking(A), { from: 'post', id: post }, { from: 'comment', id: String(comment) },
    { from: 'community', id: daPessoa }, { from: 'community_mission', id: mPessoa }]) {
    const r = await report(A, where);
    assert.deepEqual([r.status, r.body], [201, { reported: true, message: 'Obrigado. Sua denúncia foi registrada.' }]);
    assert.deepEqual((await reports()).map((x) => [x.reported_user_id, x.reporter_id, x.fast_track]), [[P, A, false]]);
    assert.equal((await report(A, { from: 'post', id: post })).status, 409);
    await q('DELETE FROM content_reports');
  }
  // Crise na observação: vale, sem o texto.
  const crisis = await report(A, { from: 'post', id: post }, { reason: 'perigoso', details: CRISIS });
  assert.deepEqual([crisis.status, crisis.body.crisis], [201, true]);
  assert.equal((await reports())[0].details, null);
  // Três, com «perigoso»: a pessoa NUNCA some nem é suspensa sozinha.
  assert.equal((await report(B, { from: 'post', id: post }, { reason: 'perigoso', details: 'Observação' })).status, 201);
  assert.equal((await report(Q, { from: 'post', id: post }, { reason: 'perigoso' })).status, 201);
  assert.equal((await call('GET', '/users/me', P)).body.user.suspension, undefined);
  assert.ok(await refOf(A, P));
  assert.ok((await call('GET', '/communities/leitura', A)).body.posts.some((x) => x.id === post));

  // ---------- Fila ----------
  const [item, ...rest] = await people();
  assert.deepEqual(rest, []);
  assert.deepEqual([item.kind, item.username, item.report_count, item.priority, item.hidden], ['person', `apelido${P}`, 3, 'alta', false]);
  assert.equal(item.id, (await reports())[0].id);
  assert.deepEqual(Object.keys(item).sort(), ['hidden', 'id', 'kind', 'priority', 'report_count', 'reports', 'username']);
  assert.doesNotMatch(JSON.stringify(item), new RegExp(`apelido(${A}|${B}|${Q})|falso|user_id|:${P}`));
  assert.equal((await restore(item.id, {}, A)).status, 403);
  assert.equal((await restore(item.id, { seen_reports: 2 })).status, 409);
  assert.equal((await call('POST', `/content-reports/admin/person/${item.id}/hide`, 1)).status, 404, 'pessoa não se esconde');
  // Suspender pelo item, com o mesmo código de sempre; depois resolver.
  const outraNova = await call('POST', '/users/admin/suspensions', 1, { kind: 'person', id: item.id, rule: 1, seen_reports: 2 });
  assert.deepEqual([outraNova.status, (await q('SELECT id FROM users WHERE suspended_at IS NOT NULL')).length], [409, 0], 'chegou uma que a equipe não leu');
  const s = await call('POST', '/users/admin/suspensions', 1, { kind: 'person', id: item.id, rule: 1, seen_reports: 3 });
  assert.equal(s.status, 200);
  assert.deepEqual((await q('SELECT id FROM users WHERE suspended_at IS NOT NULL')).map((u) => u.id), [P]);
  assert.equal((await call('GET', '/users/me', P)).body.user.suspension.reference, s.body.reference);
  // Suspensa, ainda denuncia e bloqueia.
  const byP = (await q('INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [leitura, A, 'De A']))[0].id;
  assert.equal((await report(P, { from: 'post', id: byP })).status, 201);
  assert.equal((await block(P, { from: 'post', id: byP })).status, 200);
  await q('DELETE FROM user_blocks');
  await q('DELETE FROM content_reports WHERE reporter_id = $1', [P]);
  await call('DELETE', `/users/admin/suspensions/${s.body.reference}`, 1);
  // Suspender fecha as denúncias, como ignorar: a pessoa sai da fila.
  assert.deepEqual(await people(), []);
  await q('UPDATE content_reports SET resolved_at = NULL');
  assert.equal((await restore(item.id, { seen_reports: 3 })).body.restored, true);
  assert.deepEqual(await people(), []);
  assert.equal((await restore(item.id)).status, 409);
  assert.equal((await call('POST', '/users/admin/suspensions', 1, { kind: 'person', id: item.id, rule: 1 })).status, 404, 'resolvida: fora da fila');
  await q('DELETE FROM content_reports');
  // A equipe pode ser denunciada, mas não suspensa.
  const postEquipe = (await q('INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, 1, $2) RETURNING id', [leitura, 'Da equipe']))[0].id;
  assert.equal((await report(A, { from: 'post', id: postEquipe })).status, 201);
  assert.equal((await call('POST', '/users/admin/suspensions', 1, { kind: 'person', id: (await people())[0].id, rule: 1 })).body.code, 'admin_account');
  await q('DELETE FROM content_reports');

  // ---------- Depois de decidida, a mesma conta pode denunciar de novo ----------
  assert.equal((await report(A, { from: 'post', id: post })).status, 201);
  assert.equal((await report(A, { from: 'comment', id: comment })).status, 409, 'aberta: uma só, por qualquer lugar');
  const first = (await people())[0].id;
  assert.equal((await restore(first)).status, 200);
  assert.equal((await report(A, { from: 'comment', id: comment })).status, 201);
  assert.equal((await report(A, { from: 'post', id: post })).status, 409);
  assert.equal((await restore(first)).status, 409, 'número velho não resolve a denúncia nova');
  assert.equal((await people())[0].report_count, 1);
  // A cota do dia conta também as já decididas.
  await q(`INSERT INTO content_reports (reported_user_id, reporter_id, reason, source, resolved_at)
           SELECT $1, $2, 'spam', 'ranking', NOW() FROM generate_series(1, 8)`, [B, A]);
  assert.equal((await reports()).length, 10);
  assert.equal((await report(A, { from: 'community', id: daEquipe })).body.code, 'official');
  assert.equal((await report(A, { from: 'post', id: postEquipe })).body.code, 'report_limit');
  await q('DELETE FROM content_reports');

  // ---------- De onde veio ----------
  const origin = async () => (await people()).flatMap((x) => x.reports.map((r) => [r.source, r.source_text, r.source_name]));
  for (const [where, text, name] of [[{ from: 'post', id: post }, 'Um post', null], [{ from: 'comment', id: comment }, 'Oi', null],
    [{ from: 'community', id: daPessoa }, null, 'da-pessoa'], [{ from: 'community_mission', id: mPessoa }, null, 'Da pessoa'],
    [await byRanking(A), null, 'Leitura']]) {
    assert.equal((await report(A, where)).status, 201);
    assert.deepEqual(await origin(), [[where.from, text, name]]);
    await q('DELETE FROM content_reports');
  }
  // Lido na hora, sem cópia; apagado o conteúdo, a denúncia fica e o texto some.
  const p2 = (await q('INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [leitura, P, 'texto-de-origem']))[0].id;
  const postQ = (await q('INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [leitura, Q, 'Post de Q']))[0].id;
  const c2 = (await q('INSERT INTO community_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [postQ, P, 'texto-de-origem']))[0].id;
  assert.equal((await report(A, { from: 'post', id: p2 })).status, 201);
  assert.equal((await report(B, { from: 'comment', id: c2 })).status, 201);
  assert.doesNotMatch(JSON.stringify(await reports()), /texto-de-origem/);
  await q(`UPDATE community_posts SET content = 'mudou' WHERE id = $1`, [p2]);
  assert.deepEqual(await origin(), [['post', 'mudou', null], ['comment', 'texto-de-origem', null]]);
  assert.equal((await call('DELETE', `/communities/admin/posts/${p2}`, 1, { rule: 3 })).status, 200);
  await q('DELETE FROM community_posts WHERE id = $1', [postQ]); // leva junto o comentário
  assert.deepEqual(await origin(), [['post', null, null], ['comment', null, null]]);
  assert.ok((await reports()).every((r) => r.source_post_id === null && r.source_comment_id === null));
  await q('DELETE FROM content_reports');

  // Nome lido na hora; apagada a comunidade (e a maratona dentro dela), vira null.
  const breve = await criar('breve', P);
  const mBreve = await maratona(P, 'Maratona breve');
  await q('UPDATE community_missions SET community_id = $2 WHERE id = $1', [mBreve, breve]);
  assert.equal((await report(A, { from: 'community', id: breve })).status, 201);
  assert.equal((await report(B, { from: 'community_mission', id: mBreve })).status, 201);
  await q(`UPDATE communities SET name = 'outro-nome' WHERE id = $1`, [breve]);
  assert.deepEqual(await origin(), [['community', null, 'outro-nome'], ['community_mission', null, 'Maratona breve']]);
  await q('DELETE FROM communities WHERE id = $1', [breve]);
  assert.deepEqual(await origin(), [['community', null, null], ['community_mission', null, null]]);
  await q('DELETE FROM content_reports');

  // Só o que quem denuncia consegue ver.
  const fechada = await criar('fechada', B);
  const pf = (await q('INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [fechada, P, 'Lá dentro']))[0].id;
  const co = (await q('INSERT INTO community_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [oculto, P, 'Em post oculto']))[0].id;
  const ch = (await q('INSERT INTO community_comments (post_id, user_id, content, hidden_at) VALUES ($1, $2, $3, NOW()) RETURNING id', [post, P, 'Oculto']))[0].id;
  await q('UPDATE communities SET hidden_at = NOW() WHERE id = ANY($1)', [[fechada, daPessoa]]);
  await q('UPDATE community_missions SET hidden_at = NOW() WHERE id = $1', [mPessoa]);
  for (const where of [{ from: 'post', id: pf }, { from: 'comment', id: co }, { from: 'comment', id: ch }, { from: 'community', id: daPessoa },
    { from: 'community_mission', id: mPessoa }]) {
    assert.equal((await report(A, where)).status, 404, JSON.stringify(where));
  }
  // Quem está dentro vê, e pode denunciar.
  for (const where of [{ from: 'community', id: daPessoa }, { from: 'community_mission', id: mPessoa }, { from: 'post', id: pf }]) {
    assert.equal((await report(B, where)).status, 201, JSON.stringify(where));
    await q('DELETE FROM content_reports');
  }
  await q('UPDATE communities SET hidden_at = NULL');
  await q('UPDATE community_missions SET hidden_at = NULL');
  await q('DELETE FROM communities WHERE id = $1', [fechada]);
  // Bloqueio, em qualquer sentido, não livra da denúncia nem aparece na resposta.
  const seenRef = await byRanking(A);
  for (const pair of [[P, A], [A, P]]) {
    await q('INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2)', pair);
    assert.equal(await refOf(A, P), undefined, 'some da tela');
    for (const where of [{ from: 'post', id: post }, { from: 'comment', id: comment }, seenRef]) {
      const r = await report(A, where);
      assert.deepEqual([r.status, r.body], [201, { reported: true, message: 'Obrigado. Sua denúncia foi registrada.' }]);
      await q('DELETE FROM content_reports');
    }
    // As outras regras continuam: escondido segue 404.
    assert.equal((await report(A, { from: 'post', id: oculto })).status, 404);
    // As denúncias do próprio post e comentário também não olham o bloqueio.
    for (const url of [`/communities/leitura/posts/${post}/report`, `/communities/leitura/posts/${post}/comments/${comment}/report`]) {
      assert.equal((await call('POST', url, A, { reason: 'ofensa' })).status, 201);
    }
    await q('DELETE FROM community_post_reports');
    await q('DELETE FROM community_comment_reports');
    assert.equal((await block(A, { from: 'post', id: post })).status, 200, 'bloquear de novo é igual');
    await q('DELETE FROM user_blocks');
  }

  // Chat: quem ofende e bloqueia (ou sai) não escapa. Só o tempo do par conta.
  const chat = async (m, u, text, when = '1 minute') => (await q(`INSERT INTO messages (mission_id, sender_id, content, created_at)
    VALUES ($1, $2, $3, NOW() - $4::interval) RETURNING id`, [m, u, text, when]))[0].id;
  const reportChat = (id, who) => call('POST', `/messages/${id}/report`, who, { reason: 'ofensa' });
  const convite = (m, by, used, when) => q(`INSERT INTO mission_invites (mission_id, created_by, kind, token_hash, expires_at, used_at, used_by)
    VALUES ($1, $2, 'duo', md5(random()::text) || md5(random()::text), NOW(), NOW() - $4::interval, $3)`, [m, by, used, when]);
  // Duo na mesma missão: P é a dona, A entrou pelo convite; P bloqueia.
  const dupla = await mission(P, 'active', A);
  await convite(dupla, P, A, '1 day');
  const antes = await chat(dupla, P, 'antes do par', '2 days');
  const ofensa = await chat(dupla, P, 'ofensa');
  assert.equal((await call('POST', `/messages/${dupla}/block`, P)).status, 200);
  assert.equal((await reportChat(ofensa, A)).status, 201);
  assert.equal((await reportChat(antes, A)).status, 404, 'de antes do par');
  assert.equal((await reportChat(ofensa, B)).status, 404, 'quem nunca esteve');
  // A dupla seguinte na mesma missão é outra conversa.
  await convite(dupla, P, B, '10 seconds');
  await q('UPDATE missions SET partner_id = $2 WHERE id = $1', [dupla, B]);
  const nova = await chat(dupla, P, 'para a nova dupla', '1 second');
  assert.equal((await reportChat(nova, A)).status, 404);
  assert.equal((await reportChat(nova, B)).status, 201);
  // Rival: cada um na sua missão; P bloqueia e o par acaba.
  const [mP, mA] = [await mission(P, 'active', A), await mission(A, 'active', P)];
  await q(`INSERT INTO mission_matches (mission_a_id, mission_b_id, mode, started_at) VALUES ($1, $2, 'rival', NOW() - INTERVAL '1 day')`, [mP, mA]);
  const rival = await chat(mP, P, 'ofensa rival');
  assert.equal((await call('POST', `/messages/${mP}/block`, P)).status, 200);
  assert.equal((await q('SELECT COUNT(*)::int n FROM mission_matches WHERE status = $1', ['ended']))[0].n, 1);
  assert.equal((await reportChat(rival, A)).status, 201);
  assert.equal((await reportChat(await chat(mP, P, 'depois do fim', '-1 minute'), A)).status, 404);
  assert.equal((await reportChat(await chat(mP, P, 'antes', '3 days'), A)).status, 404);
  await q('DELETE FROM missions WHERE id = ANY($1)', [[dupla, mP, mA]]);
  await q('DELETE FROM user_blocks');
  assert.deepEqual(await reports(), []);

  // ---------- Bloquear quem criou ----------
  assert.ok((await slugs(A)).includes('da-pessoa'));
  assert.deepEqual(await titles(A), ['Da pessoa', 'Da equipe']);
  const aMission = await mission(A, 'active');
  await q('INSERT INTO checkins (mission_id, user_id, day_number, completed) SELECT $1, $2, d, true FROM generate_series(1, 20) d', [aMission, A]);
  const suggested = async () => [
    ...(await call('GET', '/communities/suggest/da-pessoa', A)).body.suggestions.map((c) => c.slug),
    ...(await call('GET', `/communities/recommended/${aMission}`, A)).body.communities.map((c) => c.slug)
  ].filter((x) => x === 'da-pessoa').length;
  assert.equal(await suggested(), 2);
  await q('UPDATE communities SET member_count = 9 WHERE id = $1', [daPessoa]);
  assert.equal((await call('GET', `/communities/smart-suggest/${aMission}`, A)).body.community.slug, 'da-pessoa');
  for (const where of [await byRanking(A), { from: 'community', id: daPessoa }, { from: 'community_mission', id: mPessoa }]) {
    const r = await block(A, where);
    assert.deepEqual([r.status, r.body.blocked], [200, true]);
    assert.doesNotMatch(JSON.stringify(r.body), /apelido|_id/);
    assert.deepEqual(await blocks(), [{ blocker_id: A, blocked_id: P }]);
    assert.ok(!(await slugs(A)).includes('da-pessoa'));
    assert.deepEqual(await titles(A), ['Da equipe']);
    assert.equal(await suggested(), 0);
    assert.notEqual((await call('GET', `/communities/smart-suggest/${aMission}`, A)).body.community?.slug, 'da-pessoa');
    assert.equal(await refOf(A, P), undefined, 'some do ranking');
    // Só para quem bloqueou: B e a própria pessoa continuam vendo.
    for (const u of [B, P]) assert.ok((await slugs(u)).includes('da-pessoa'));
    if (where.id === daPessoa) await q('INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2)', [P, B]);
    if (where.id === daPessoa) assert.ok((await slugs(B)).includes('da-pessoa'), 'quem foi bloqueado não perde a comunidade');
    await q('DELETE FROM user_blocks');
  }
  // B está na maratona e bloqueia quem criou: some da lista, o registro continua.
  assert.equal((await block(B, { from: 'community_mission', id: mPessoa })).status, 200);
  assert.deepEqual(await titles(B), ['Da equipe']);
  assert.equal((await call('POST', `/community-missions/leitura/${mPessoa}/checkin`, B)).status, 201);
  await q('DELETE FROM user_blocks');
  // Par ativo: o bloqueio é pelo chat, como nas outras telas.
  const duo = await mission(A, 'active', P);
  assert.equal((await block(A, { from: 'community', id: daPessoa })).body.code, 'active_pair');
  await q('DELETE FROM missions WHERE id = $1', [duo]);

  // ---------- Corridas ----------
  assert.deepEqual((await Promise.all([1, 2].map(() => report(A, { from: 'post', id: post })))).map((r) => r.status).sort(), [201, 409]);
  await q('DELETE FROM content_reports');
  // Uma pessoa denuncia a outra ao mesmo tempo, muitas vezes: sem impasse.
  for (let i = 0; i < 15; i += 1) {
    const both = await Promise.all([report(A, { from: 'post', id: post }), report(P, { from: 'post', id: byP })]);
    assert.deepEqual(both.map((r) => r.status), [201, 201]);
    const queue = await people();
    const mixed = await Promise.all([restore(queue[0].id), restore(queue[1].id), report(B, { from: 'post', id: post })]);
    assert.deepEqual(mixed.map((r) => r.status), [200, 200, 201]);
    // A de B ou entrou antes de ignorar, ou continua na fila: nunca some sem marca.
    assert.ok((await reports()).every((r) => r.resolved_at || r.reporter_id === B));
    await q('DELETE FROM content_reports');
  }
  // A pessoa exclui a conta enquanto é denunciada: 201 ou 404, e nada fica.
  for (let i = 0; i < 12; i += 1) {
    const X = 4200 + i;
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES ($1, $2, $3, $4, NOW())`, [X, `x${X}`, `x${X}@exemplo.test`, hash]);
    const xp = (await q('INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [leitura, X, 'X']))[0].id;
    await q(`INSERT INTO content_reports (reported_user_id, reporter_id, reason, source) VALUES ($1, $2, 'spam', 'ranking')`, [X, B]);
    const id = (await people())[0].id;
    const all = await Promise.all([call('DELETE', '/users/me', X, { password: 'senha-de-teste' }), report(A, { from: 'post', id: xp }),
      restore(id), report(X, { from: 'post', id: post })]);
    assert.equal(all[0].status, 200, JSON.stringify(all[0].body));
    assert.ok(all.every((r) => r.status < 500), JSON.stringify(all.map((r) => [r.status, r.body])));
    assert.deepEqual(await reports(), []);
  }
  // Uma exclusão de conta em curso: ignorar espera a vez, e não disputa as linhas.
  assert.equal((await report(A, { from: 'post', id: post })).status, 201);
  await q('BEGIN');
  await q(require('../lib/account-deletion').ACCOUNT_DELETION_LOCK_SQL);
  let done = false;
  const turn = restore((await people())[0].id).then((r) => { done = true; return r; });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(done, false);
  await q('COMMIT');
  assert.equal((await turn).status, 200);
  await q('DELETE FROM content_reports');
  // Origem em post de outra pessoa que sai: sem impasse com a equipe ignorando.
  for (let i = 0; i < 10; i += 1) {
    const X = 4400 + i;
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES ($1, $2, $3, $4, NOW())`, [X, `z${X}`, `z${X}@exemplo.test`, hash]);
    const xp = (await q('INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [leitura, X, 'X']))[0].id;
    const cs = [];
    for (let n = 0; n < 2; n += 1) cs.push((await q('INSERT INTO community_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [xp, P, `c${n}`]))[0].id);
    assert.equal((await report(A, { from: 'comment', id: cs[1] })).status, 201);
    const id = (await people())[0].id;
    const all = await Promise.all([call('DELETE', '/users/me', X, { password: 'senha-de-teste' }), restore(id), report(B, { from: 'comment', id: cs[0] })]);
    assert.equal(all[0].status, 200, JSON.stringify(all[0].body));
    assert.ok(all.every((r) => r.status < 500), JSON.stringify(all.map((r) => [r.status, r.body])));
    assert.ok((await reports()).every((r) => r.source_comment_id === null && r.reported_user_id === P));
    await q('DELETE FROM content_reports');
  }
  // Conta excluída no meio, de forma controlada: a denúncia espera e recebe 404.
  await q(`INSERT INTO users (id, username, email, password) VALUES (4300, 'y', 'y@exemplo.test', $1)`, [hash]);
  const yc = await criar('de-y', 4300);
  await q('BEGIN');
  await q('UPDATE communities SET created_by = NULL WHERE id = $1', [yc]);
  await q('DELETE FROM users WHERE id = 4300');
  const late = report(A, { from: 'community', id: yc });
  for (let i = 0; i < 300; i += 1) {
    if ((await q(`SELECT COUNT(*)::int n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`))[0].n) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  await q('COMMIT');
  assert.equal((await late).status, 404);

  // Quem saiu da comunidade: o código deixa de valer.
  const old = await byRanking(A);
  assert.equal((await call('DELETE', '/communities/leitura/members/me', P)).body.left, true);
  assert.equal((await report(A, old)).status, 404);
});
