// Motivo das decisões e resultado das denúncias (036) no Postgres real: cada
// medida grava junto, só as próprias, a regra é obrigatória, nada diz quem
// denunciou, o denunciante não descobre bloqueio nem suspensão, corridas, e o
// servidor novo sem a 036.
// Pulado sem DECISIONS_TEST_DATABASE_URL apontando para um banco LOCAL e
// descartável (nexus_decisions_test; o esquema é recriado).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.DECISIONS_TEST_DATABASE_URL || '';
const localTestDb = /\/nexus_decisions_test$/.test(dbUrl) && /@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const psqlFile = (...file) => execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
  '-c', 'SET client_min_messages TO warning', '-f', path.join(repoRoot, ...file)], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
const MIGRATION = ['migrations', '036_moderation_decisions.sql'];
const SENHA = 'senha-de-teste';

test('Postgres: motivo das decisões e resultado das denúncias', {
  skip: localTestDb ? false : 'Defina DECISIONS_TEST_DATABASE_URL para um Postgres local descartável (nexus_decisions_test).',
  timeout: 120000
}, async (t) => {
  const { Client } = require('pg');
  const admin = new Client({ connectionString: dbUrl });
  await admin.connect();
  t.after(async () => { try { await admin.end(); } catch (_) { /* nada */ } });
  const q = async (sql, p) => (await admin.query(sql, p)).rows;
  const n = async (from, p) => (await q(`SELECT COUNT(*)::int n FROM ${from}`, p))[0].n;
  await q('DROP SCHEMA IF EXISTS public CASCADE');
  await q('CREATE SCHEMA public');
  const files = fs.readdirSync(path.join(repoRoot, 'migrations')).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort();
  for (const f of files.filter((f) => f < '036')) psqlFile('migrations', f);
  psqlFile('scripts', 'sql', 'papel-do-app.sql');

  const appUrl = new URL(dbUrl);
  appUrl.username = 'nexus_app';
  appUrl.password = '';
  Object.assign(process.env, { DATABASE_URL: appUrl.toString(), DATABASE_SSL: 'disable', JWT_SECRET: 'teste-apenas-local', NODE_ENV: 'test' });
  const jwt = require('jsonwebtoken');
  const bcrypt = require('bcryptjs');
  const app = require('../server');
  const { db } = require('../lib/db');
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });

  // 1 é a equipe; P publica; A, B e C denunciam e participam; D só denuncia; K sem 18+.
  const [P, A, B, C, D, K] = [5051, 5052, 5053, 5054, 5055, 5056];
  const hash = await bcrypt.hash(SENHA, 4);
  const user = (id, adult = true) => q(`INSERT INTO users (id, username, email, password, adult_confirmed_at)
    VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [id, `apelido${id}`, `falso${id}@exemplo.test`, hash, adult ? new Date() : null]);
  for (const id of [1, P, A, B, C, D]) await user(id);
  await user(K, false);
  const participa = async (u) => {
    const m = (await q(`INSERT INTO missions (user_id, title, category, level, status, mode, area, duration_days, proof_mode, started_at, ends_at)
      VALUES ($1, 'Ler', 'estudo', 'iniciante', 'active', 'solo', 'mente', 30, 'self_report', NOW() - INTERVAL '10 days', NOW() + INTERVAL '20 days') RETURNING id`, [u]))[0].id;
    await q('INSERT INTO checkins (mission_id, user_id, day_number, completed) SELECT $1, $2, d, true FROM generate_series(1, 7) d', [m, u]);
  };
  for (const u of [A, B, C]) await participa(u);
  const leitura = (await q(`SELECT id FROM communities WHERE slug = 'leitura'`))[0].id;
  const post = async (u = P) => (await q('INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [leitura, u, 'texto-secreto']))[0].id;
  const comment = async (p, u = P) => (await q('INSERT INTO community_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [p, u, 'texto-secreto']))[0].id;
  const turma = (await q(`INSERT INTO communities (name, slug, category, area, created_by) VALUES ('Turma', 'turma', 'x', 'mente', $1) RETURNING id`, [P]))[0].id;
  const corrida = (await q(`INSERT INTO community_missions (community_id, title, description, mode, scope, duration_days, max_participants, created_by, start_day, starts_at, ends_at, status)
    VALUES ($1, 'Maratona', 'x', 'maratona', 'comunidade', 10, 50, $2, (NOW() AT TIME ZONE 'Europe/Lisbon')::date, NOW(), NOW() + INTERVAL '10 days', 'open') RETURNING id`, [leitura, P]))[0].id;
  const duo = (await q(`INSERT INTO missions (user_id, partner_id, title, category, level, status, mode, area, duration_days, proof_mode, started_at, ends_at, pair_started_at)
    VALUES ($1, $2, 'Ler', 'estudo', 'iniciante', 'active', 'parceiro', 'mente', 30, 'self_report', NOW() - INTERVAL '10 days', NOW() + INTERVAL '20 days', NOW() - INTERVAL '10 days') RETURNING id`, [P, A]))[0].id;
  const message = async () => (await q('INSERT INTO messages (mission_id, sender_id, content) VALUES ($1, $2, $3) RETURNING id', [duo, P, 'texto-secreto']))[0].id;

  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const call = async (method, p, who, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${jwt.sign({ userId: who, pv: 0 }, process.env.JWT_SECRET)}` } : {}) },
      body: method === 'GET' ? undefined : JSON.stringify(body || {})
    });
    return { status: r.status, body: await r.json() };
  };
  const report = async (who, kind, id, reason = 'ofensa', expected = 201) => {
    const where = { post: `/communities/leitura/posts/${id}/report`, message: `/messages/${id}/report` }[kind]
      || (kind === 'comment' ? `/communities/leitura/posts/${(await q('SELECT post_id FROM community_comments WHERE id = $1', [id]))[0].post_id}/comments/${id}/report` : '/content-reports');
    const r = await call('POST', where, who, { kind, id, reason });
    assert.equal(r.status, expected, JSON.stringify(r.body));
  };
  const chatReport = async (id) => (await q('SELECT id FROM message_reports WHERE message_id = $1 ORDER BY id', [id]))[0].id;
  // As ações da equipe, uma por tipo.
  const remove = async (kind, id, rule, who = 1) => {
    const body = rule === undefined ? {} : { rule };
    if (kind === 'post') return call('DELETE', `/communities/admin/posts/${id}`, who, body);
    if (kind === 'comment') return call('DELETE', `/communities/admin/comments/${id}`, who, body);
    if (kind === 'message') return call('POST', `/messages/admin/reports/${await chatReport(id)}/delete-message`, who, body);
    return call('POST', `/content-reports/admin/${kind}/${id}/hide`, who, body);
  };
  const keep = async (kind, id) => {
    if (kind === 'message') return call('POST', `/messages/admin/reports/${await chatReport(id)}/dismiss`, 1);
    if (kind === 'post' || kind === 'comment') return call('POST', `/communities/admin/${kind}s/${id}/restore`, 1);
    return call('POST', `/content-reports/admin/${kind}/${id}/restore`, 1);
  };
  const suspend = (kind, id, rule, who = 1) => call('POST', '/users/admin/suspensions', who, { kind, id, rule });
  const mine = async (who) => (await call('GET', '/users/me/decisions', who)).body.decisions;
  const results = async (who) => (await call('GET', '/users/me/report-results', who)).body.results;
  const rows = () => q('SELECT * FROM moderation_decisions ORDER BY id');
  const reset = async () => {
    if ((await q(`SELECT to_regclass('moderation_decisions') t`))[0].t) await q('TRUNCATE moderation_decisions, report_outcomes');
    await q('TRUNCATE community_post_reports, community_comment_reports, message_reports, content_reports, user_blocks');
    await q('UPDATE communities SET hidden_at = NULL, restored_at = NULL');
    await q('UPDATE community_missions SET hidden_at = NULL, restored_at = NULL');
    await q('UPDATE users SET suspended_at = NULL');
  };
  const make = { post, comment: async () => comment(await post(C)), message, community: async () => turma, community_mission: async () => corrida };
  const KINDS = Object.keys(make);
  const table = { post: 'community_posts', comment: 'community_comments', message: 'messages', community: 'communities', community_mission: 'community_missions' };
  const still = (kind, id) => n(`${table[kind]} i WHERE id = $1 AND (to_jsonb(i) ->> 'hidden_at') IS NULL`, [id]);

  // ---------- Servidor novo, banco SEM a 036 ----------
  for (const p of ['decisions', 'report-results']) assert.equal((await call('GET', `/users/me/${p}`, P)).status, 503);
  for (const kind of KINDS) {
    const id = await make[kind]();
    await report(A, kind, id, 'spam');
    const r = await remove(kind, id, 3);
    assert.deepEqual([r.status, r.body.code], [503, 'unavailable'], kind);
    assert.equal(await still(kind, id), 1, `${kind}: sem registrar, nada muda`);
    if (kind === 'message') assert.equal((await suspend('message_report', await chatReport(id), 2)).status, 503);
    assert.equal((await keep(kind, id)).status, 200, `${kind}: ignorar continua`);
  }
  assert.equal(await n('users WHERE suspended_at IS NOT NULL'), 0);
  const urgente = await post();
  await report(A, 'post', urgente, 'perigoso');
  assert.equal(await still('post', urgente), 0, 'esconder sozinho continua');
  await reset();

  // ---------- A migração: duas vezes, sem reaplicar o papel; só leitura antes e depois ----------
  psqlFile('scripts', 'sql', '036-antes.sql');
  psqlFile(...MIGRATION);
  psqlFile(...MIGRATION);
  assert.match(psqlFile('scripts', 'sql', '036-depois.sql'), /nexus_app *\| public\.moderation_decisions *\| t *\| t *\| t/);

  // ---------- Regra obrigatória, só a equipe ----------
  for (const kind of KINDS) {
    const id = await make[kind]();
    await report(A, kind, id, 'spam');
    for (const rule of [undefined, null, 0, 5, -1, 1.5, '2', [2], { a: 1 }, true, 'ofensa']) {
      assert.deepEqual([(await remove(kind, id, rule)).body.code, (await suspend(kind === 'message' ? 'message_report' : kind, 1, rule)).body.code],
        ['rule_required', 'rule_required'], `${kind} ${JSON.stringify(rule)}`);
    }
    for (const [who, status] of [[null, 401], [P, 403], [A, 403]]) assert.equal((await remove(kind, id, 2, who)).status, status);
    assert.equal(await still(kind, id), 1);
  }
  assert.deepEqual([await rows(), await n('report_outcomes'), await n('users WHERE suspended_at IS NOT NULL')], [[], 0, 0]);
  await reset();

  // ---------- Cada medida da equipe grava a decisão e o resultado ----------
  for (const kind of KINDS) {
    const hides = kind.startsWith('community');
    const id = await make[kind]();
    await report(A, kind, id, 'spam');
    assert.equal((await remove(kind, id, 2)).status, 200);
    const [d, ...rest] = await mine(P);
    assert.equal(rest.length, 0);
    assert.deepEqual(Object.keys(d), ['id', 'measure', 'item', 'rule', 'rule_text', 'with_post', 'from_report', 'automatic', 'decided_at', 'reverted_at']);
    assert.deepEqual([d.measure, d.item.kind, d.rule, d.rule_text, d.with_post, d.from_report, d.automatic, d.reverted_at],
      [hides ? 'hidden' : 'deleted', kind, 2, 'É proibido ofender, ameaçar, perseguir, discriminar ou expor alguém.', false, kind === 'message' ? null : true, false, null]);
    assert.ok(d.item.created_at);
    assert.deepEqual((await results(A)).map((r) => [Object.keys(r).join(), r.kind, r.outcome]), [['id,kind,outcome,reported_at,decided_at', kind, 'removed']]);
    // Só as próprias.
    for (const who of [A, B, 1]) assert.deepEqual(await mine(who), []);
    for (const who of [P, B, 1]) assert.deepEqual(await results(who), []);
    // De novo não duplica.
    const again = hides ? await remove(kind, id, 3) : kind === 'message' ? await call('POST', '/messages/admin/reports/999999/delete-message', 1, { rule: 3 }) : await remove(kind, id, 3);
    assert.equal(again.status, hides ? 200 : 404);
    assert.deepEqual([(await mine(P)).map((x) => x.rule), (await results(A)).length], [[2], 1]);
    if (hides) {
      // Restaurar desfaz; esconder de novo é outra decisão.
      assert.equal((await keep(kind, id)).status, 200);
      assert.ok((await mine(P))[0].reverted_at);
      assert.deepEqual((await results(A)).map((r) => r.outcome), ['kept']);
      await report(B, kind, id);
      assert.equal((await remove(kind, id, 4)).status, 200);
      assert.deepEqual((await mine(P)).map((x) => [x.rule, !!x.reverted_at]), [[4, false], [2, true]]);
    }
    await reset();
  }

  // ---------- Ignorar: «kept», nada para quem publicou ----------
  for (const kind of KINDS) {
    const id = await make[kind]();
    await report(A, kind, id, 'spam');
    assert.equal((await keep(kind, id)).status, 200);
    assert.deepEqual([(await results(A)).map((r) => r.outcome), await mine(P)], [['kept'], []], kind);
    await reset();
  }
  // Lista desatualizada (409): nada gravado.
  const velho = await post();
  await report(A, 'post', velho);
  assert.equal((await call('POST', `/communities/admin/posts/${velho}/restore`, 1, { seen_reports: 0 })).status, 409);
  assert.equal(await n('report_outcomes'), 0);
  await reset();

  // ---------- Automático: a regra sai da denúncia; restaurar desfaz ----------
  for (const [reason, rule] of [['perigoso', 4], ['ofensa', 2], ['improprio', 3], ['spam', 3], ['outro', 1]]) {
    for (const kind of KINDS.filter((k) => k !== 'message')) {
      const id = await make[kind]();
      for (const who of reason === 'perigoso' ? [A] : [A, B, C]) await report(who, kind, id, reason);
      assert.equal(await still(kind, id), 0);
      assert.deepEqual((await mine(P)).map((d) => [d.measure, d.item.kind, d.rule, d.automatic, d.from_report, d.reverted_at]),
        [['hidden', kind, rule, true, true, null]], `${kind} ${reason}`);
      assert.equal(await n('report_outcomes'), 0, 'ninguém conferiu ainda');
      assert.equal((await keep(kind, id)).status, 200);
      assert.ok((await mine(P))[0].reverted_at);
      await reset();
    }
  }

  // ---------- Post apagado leva os comentários ----------
  const cheio = await post();
  const deA = await comment(cheio, A);
  const deA2 = await comment(cheio, A);
  await comment(cheio, P);
  await report(B, 'comment', deA, 'spam');
  await report(B, 'post', cheio, 'improprio');
  assert.equal((await remove('post', cheio, 3)).status, 200);
  assert.deepEqual((await mine(A)).map((d) => [d.measure, d.item.kind, d.rule, d.rule_text, d.with_post, d.from_report, d.automatic]),
    [deA, deA2].map(() => ['deleted', 'comment', null, null, true, false, false]));
  assert.deepEqual((await mine(P)).map((d) => [d.item.kind, d.with_post, d.rule]), [['comment', true, null], ['post', false, 3]]);
  assert.deepEqual((await results(B)).map((r) => [r.kind, r.outcome]).sort(), [['comment', 'removed'], ['post', 'removed']]);
  await reset();

  // ---------- Suspender e reverter ----------
  const doPost = await post();
  await report(A, 'post', doPost);
  const s = await suspend('post', doPost, 1);
  assert.equal(s.body.already, false);
  assert.equal((await suspend('post', doPost, 4)).body.already, true);
  let [d, ...more] = await mine(P); // a conta suspensa abre a lista
  assert.deepEqual([more.length, d.measure, d.item.kind, d.rule, d.from_report, d.reference], [0, 'suspended', 'post', 1, true, s.body.reference]);
  assert.deepEqual((await results(A)), [], 'quem denunciou não sabe da suspensão');
  assert.equal((await call('DELETE', `/users/admin/suspensions/${s.body.reference}`, 1)).status, 200);
  assert.ok((await mine(P))[0].reverted_at);
  assert.equal((await suspend('post', doPost, 4)).body.already, false);
  assert.deepEqual((await mine(P)).map((x) => [x.rule, !!x.reverted_at]), [[4, false], [1, true]]);
  await reset();
  // Um servidor antigo reverteu sem registrar: a decisão velha se fecha na próxima.
  await report(A, 'post', doPost);
  await suspend('post', doPost, 1);
  await q('UPDATE users SET suspended_at = NULL');
  assert.equal((await suspend('post', doPost, 2)).body.already, false);
  assert.deepEqual((await mine(P)).map((x) => !!x.reverted_at), [false, true]);
  await reset();
  // Mensagem: só o par podia denunciar, então nada diz que foi a conversa.
  const falada = await message();
  await report(A, 'message', falada);
  assert.equal((await suspend('message_report', await chatReport(falada), 2)).status, 200);
  [d] = await mine(P);
  assert.deepEqual([d.item, d.from_report, d.rule], [null, null, 2]);
  const pelaConversa = Object.keys(d).map((k) => [k, d[k] === null]);
  await reset();
  // Pessoa: suspender ou ignorar, com ou sem bloqueio, quem denunciou vê o mesmo.
  const vistos = [];
  for (const acao of ['suspender', 'ignorar']) {
    for (const bloqueio of [null, [P, A], [A, P]]) {
      const denunciar = () => call('POST', '/content-reports', A, { kind: 'person', from: 'post', id: doPost, reason: 'ofensa' });
      assert.equal((await denunciar()).status, 201);
      await call('POST', '/content-reports', B, { kind: 'person', from: 'post', id: doPost, reason: 'spam' });
      if (bloqueio) await q('INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2)', bloqueio);
      const id = (await q('SELECT MIN(id) id FROM content_reports'))[0].id;
      const r = acao === 'suspender' ? await suspend('person', id, 2) : await call('POST', `/content-reports/admin/person/${id}/restore`, 1);
      assert.equal(r.status, 200);
      const dia = (await q(`SELECT to_char(NOW() AT TIME ZONE 'Europe/Lisbon', 'YYYY-MM-DD') d`))[0].d;
      const saw = await results(A);
      assert.deepEqual(saw.map(({ id: _, reported_at: __, ...x }) => x), [{ kind: 'user', outcome: 'reviewed', decided_at: dia }]);
      assert.deepEqual(Object.keys(saw[0]), ['id', 'kind', 'outcome', 'reported_at', 'decided_at']);
      assert.equal((await results(B)).length, 1);
      const deP = await mine(P);
      assert.deepEqual(deP.map((x) => Object.keys(x).map((k) => [k, x[k] === null])), acao === 'suspender' ? [pelaConversa] : [], 'igual à que nasceu na conversa');
      // Denunciar de novo responde igual; reverter ou ignorar depois não muda o resultado.
      if (acao === 'suspender') {
        assert.equal((await call('GET', '/content-reports/admin', 1)).body.people.length, 0);
        assert.equal((await call('DELETE', `/users/admin/suspensions/${r.body.reference}`, 1)).status, 200);
      }
      assert.deepEqual(await results(A), saw);
      const deNovo = await denunciar();
      vistos.push([deNovo.status, deNovo.body]);
      await reset();
    }
  }
  assert.equal(new Set(vistos.map((v) => JSON.stringify(v))).size, 1);
  assert.equal(vistos[0][0], 201);
  // Já suspensa por outro item: a denúncia de pessoa fecha do mesmo jeito.
  await report(A, 'post', doPost);
  await suspend('post', doPost, 1);
  await call('POST', '/content-reports', B, { kind: 'person', from: 'post', id: doPost, reason: 'ofensa' });
  assert.equal((await suspend('person', (await q('SELECT id FROM content_reports'))[0].id, 2)).body.already, true);
  assert.deepEqual([(await results(B)).map((r) => r.outcome), (await mine(P)).map((x) => x.rule)], [['reviewed'], [1]]);
  await reset();
  await assert.rejects(q(`INSERT INTO report_outcomes (reporter_id, item_kind, report_id, outcome, reported_at) VALUES ($1, 'user', 1, 'kept', NOW())`, [A]), { code: '23514' });

  // ---------- A equipe confirma o que o automático escondeu ----------
  for (const kind of ['community', 'community_mission']) {
    const id = await make[kind]();
    await report(A, kind, id, 'perigoso');
    const [auto] = await mine(P);
    assert.deepEqual([auto.rule, auto.automatic], [4, true]);
    for (const rule of [3, 1]) { // a segunda vez não troca a regra da equipe
      assert.equal((await remove(kind, id, rule)).status, 200);
      assert.deepEqual(await mine(P), [{ ...auto, rule: 3, rule_text: 'É proibido conteúdo sexual, violento ou ilegal, spam e golpe.', automatic: false }]);
    }
    assert.deepEqual((await results(A)).map((r) => r.outcome), ['removed']);
    // Escondido antes da 036, sem decisão guardada: confirmar grava a primeira.
    await q('DELETE FROM moderation_decisions');
    assert.equal((await remove(kind, id, 2)).status, 200);
    assert.deepEqual((await mine(P)).map((x) => [x.rule, x.automatic]), [[2, false]]);
    await reset();
  }

  // ---------- Quem publicou bloqueou quem denunciou ----------
  for (const kind of KINDS) {
    const id = await make[kind]();
    await report(A, kind, id, 'spam');
    await report(kind === 'message' ? A : B, kind, id, 'spam', kind === 'message' ? 409 : 201);
    await q('INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2)', [P, A]);
    assert.equal((await keep(kind, id)).status, 200);
    assert.deepEqual(await results(A), [], `${kind}: «mantido» revelaria o bloqueio`);
    if (kind !== 'message') assert.deepEqual((await results(B)).map((r) => r.outcome), ['kept']);
    await reset();
    // Quem bloqueou foi quem denunciou: já sabe, recebe o resultado.
    const id2 = await make[kind]();
    await report(A, kind, id2, 'spam');
    await q('INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2)', [A, P]);
    await keep(kind, id2);
    assert.deepEqual((await results(A)).map((r) => r.outcome), ['kept']);
    await reset();
  }
  // Comentário de outra pessoa no post de quem bloqueou: também some para A.
  const alheio = await comment(await post(P), B);
  await report(A, 'comment', alheio, 'spam');
  await q('INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2)', [P, A]);
  await keep('comment', alheio);
  assert.deepEqual(await results(A), []);
  await reset();

  // ---------- Nada de texto, nome ou quem denunciou; páginas; negados ----------
  const p1 = await post();
  await report(A, 'post', p1);
  await remove('post', p1, 2);
  const full = JSON.stringify([await rows(), await q('SELECT * FROM report_outcomes'), await call('GET', '/users/me/decisions', P), await call('GET', '/users/me/report-results', A)]);
  assert.doesNotMatch(full, /texto-secreto|apelido|falso/);
  assert.doesNotMatch(JSON.stringify([await rows(), await mine(P)]), new RegExp(`${A}|reporter`));
  assert.doesNotMatch(JSON.stringify([await q('SELECT * FROM report_outcomes'), await results(A)]), new RegExp(`${P}|author|user_id`));
  const cols = (await q(`SELECT column_name c FROM information_schema.columns WHERE table_name = 'moderation_decisions'`)).map((r) => r.c).sort();
  assert.deepEqual(cols, ['automatic', 'decided_at', 'from_report', 'id', 'item_created_at', 'item_id', 'item_kind', 'measure', 'reverted_at', 'rule', 'user_id', 'with_post']);
  await reset();
  await q(`INSERT INTO moderation_decisions (user_id, measure, item_kind, item_id, rule, from_report, automatic)
           SELECT CASE WHEN g % 2 = 0 THEN $1::int ELSE $2::int END, 'deleted', 'post', g, 3, true, false FROM generate_series(1, 90) g`, [P, B]);
  await q(`INSERT INTO report_outcomes (reporter_id, item_kind, report_id, outcome, reported_at) SELECT $1, 'post', g, 'kept', NOW() FROM generate_series(1, 21) g`, [K]);
  const seen = [];
  for (let before = '', page = 1; before !== null; page += 1) {
    const r = await call('GET', `/users/me/decisions${before}`, P);
    assert.equal(r.body.decisions.length, page < 3 ? 20 : 5);
    assert.match(r.body.contact, /@/);
    seen.push(...r.body.decisions.map((x) => x.id));
    before = r.body.next_before === null ? null : `?before=${r.body.next_before}`;
  }
  assert.deepEqual([seen.length, new Set(seen).size, await n('moderation_decisions WHERE user_id = $1 AND id = ANY($2)', [P, seen])], [45, 45, 45]);
  assert.deepEqual([(await results(K)).length, (await call('GET', '/users/me/report-results', K)).body.next_before != null], [20, true], 'sem 18+ também abre');
  for (const p of ['decisions', 'report-results']) {
    assert.equal((await call('GET', `/users/me/${p}`, null)).status, 401);
    for (const bad of ['0', '-1', 'x', '1;', '99999999999', '1&before=2']) assert.equal((await call('GET', `/users/me/${p}?before=${bad}`, P)).status, 400, bad);
    assert.equal((await call('GET', `/users/me/${p}?user_id=${B}`, P)).status, 200);
  }
  assert.ok((await mine(P)).every((x) => seen.includes(x.id)), 'pedir a de outra pessoa não adianta');
  await reset();

  // ---------- Uma falha desfaz as duas ----------
  await q('ALTER TABLE moderation_decisions ADD CONSTRAINT quebra CHECK (user_id <> 5051)');
  for (const kind of KINDS) {
    const id = await make[kind]();
    await report(A, kind, id, 'spam');
    assert.equal((await remove(kind, id, 2)).status, 500);
    assert.equal(await still(kind, id), 1);
    assert.equal(await n('report_outcomes'), 0);
    if (kind !== 'message') {
      await report(B, kind, id, 'perigoso', 500);
      assert.equal(await still(kind, id), 1);
    }
    assert.equal((await suspend(kind === 'message' ? 'message_report' : kind, kind === 'message' ? await chatReport(id) : id, 2)).status, 500);
    assert.equal(await n('users WHERE suspended_at IS NOT NULL'), 0);
  }
  await q('ALTER TABLE moderation_decisions DROP CONSTRAINT quebra');
  await q('CREATE FUNCTION nao() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION \'não\'; END $f$');
  await q('CREATE TRIGGER nao BEFORE DELETE ON community_posts FOR EACH ROW EXECUTE FUNCTION nao()');
  await reset();
  assert.equal((await remove('post', doPost, 2)).status, 500);
  assert.deepEqual(await rows(), [], 'a ação falhou: nenhuma decisão');
  await q('DROP TRIGGER nao ON community_posts');

  // ---------- Ao mesmo tempo ----------
  // Dois toques: uma decisão só.
  const dois = await post();
  await report(A, 'post', dois);
  const juntos = await Promise.all([suspend('post', dois, 1), suspend('post', dois, 2), remove('post', dois, 1), remove('post', dois, 2)]);
  assert.ok(juntos.every((r) => [200, 404].includes(r.status)), JSON.stringify(juntos));
  assert.equal(juntos.slice(2).filter((r) => r.status === 200).length, 1);
  assert.equal(await n(`moderation_decisions WHERE measure = 'deleted'`), 1);
  assert.ok(await n(`moderation_decisions WHERE measure = 'suspended'`) <= 1);
  await reset();
  // Denunciar um ao outro, comentar, apagar e excluir contas, muitas vezes: sem
  // impasse, sem 500, e nada de quem saiu fica nas duas tabelas.
  for (let i = 0; i < 12; i += 1) {
    const [X, Y] = [5200 + 2 * i, 5201 + 2 * i];
    for (const u of [X, Y]) { await user(u); await participa(u); await q(`INSERT INTO community_members (community_id, user_id, rank) VALUES ($1, $2, '')`, [leitura, u]); }
    const [px, py] = [await post(X), await post(Y)];
    await comment(px, Y);
    const route = (p) => `/communities/leitura/posts/${p}/report`;
    await q(`INSERT INTO community_post_reports (post_id, reporter_id, reason) VALUES ($1, $2, 'spam')`, [px, B]);
    const all = await Promise.all([
      call('POST', route(px), Y, { reason: 'perigoso' }), call('POST', route(py), X, { reason: 'perigoso' }),
      call('POST', `/communities/leitura/posts/${px}/comments`, Y, { content: 'Oi' }), call('POST', `/communities/leitura/posts/${px}/comments`, X, { content: 'Oi' }),
      remove('post', px, 2), keep('post', py), suspend('post', py, 1),
      ...(i % 2 ? [call('DELETE', '/users/me', X, { password: SENHA }), call('DELETE', '/users/me', Y, { password: SENHA })] : [])
    ]);
    // Já era assim antes daqui: 500 calmo ao comentar num post que acabou de
    // sair, e ao denunciar com a própria conta saindo. O resto, nunca.
    assert.ok(all.every((r, at) => r.status < 500 || at === 2 || at === 3 || (i % 2 && at < 2)), JSON.stringify(all.map((r) => [r.status, r.body])));
    if (i % 2) {
      assert.deepEqual(all.slice(-2).map((r) => r.status), [200, 200]);
      assert.equal(await n('moderation_decisions WHERE user_id = ANY($1)', [[X, Y]]) + await n('report_outcomes WHERE reporter_id = ANY($1)', [[X, Y]]), 0);
    }
  }

  assert.equal((await q('SELECT deadlocks::int d FROM pg_stat_database WHERE datname = current_database()'))[0].d, 0);

  // ---------- Excluir a conta, também por um servidor antigo ----------
  await user(5300);
  for (const old of [false, true]) {
    await user(5300);
    await q(`INSERT INTO moderation_decisions (user_id, measure, item_kind, item_id, rule, from_report, automatic) VALUES (5300, 'deleted', 'post', 800000, 1, true, false)`);
    await q(`INSERT INTO report_outcomes (reporter_id, item_kind, report_id, outcome, reported_at) VALUES (5300, 'post', 800000, 'kept', NOW())`);
    if (old) await db.query('DELETE FROM users WHERE id = 5300');
    else assert.equal((await call('DELETE', '/users/me', 5300, { password: SENHA })).body.deleted, true);
    assert.equal(await n('moderation_decisions WHERE user_id = 5300') + await n('report_outcomes WHERE reporter_id = 5300'), 0);
  }

  // ---------- Volta (só no ensaio) e de novo ----------
  psqlFile('scripts', 'sql', '036-volta-so-ensaio.sql');
  assert.equal(await n(`schema_migrations WHERE version = '036_moderation_decisions'`), 0);
  await user(5301);
  assert.equal((await call('DELETE', '/users/me', 5301, { password: SENHA })).body.deleted, true);
  psqlFile(...MIGRATION);
  assert.deepEqual(await mine(P), []);
});
