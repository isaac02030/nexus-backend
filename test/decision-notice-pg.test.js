// Aviso por e-mail de que há uma decisão (038), no Postgres real: cada medida
// avisa a pessoa certa depois da resposta, um e-mail só, nunca dado sensível, e
// tudo o que não pode sair. NENHUM e-mail real: o fetch do Resend é trocado aqui.
// Pulado sem DECISION_NOTICE_TEST_DATABASE_URL apontando para um banco LOCAL e
// descartável (nexus_decision_notice_test; o esquema é recriado).
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');

const dbUrl = process.env.DECISION_NOTICE_TEST_DATABASE_URL || '';
const localTestDb = /\/nexus_decision_notice_test$/.test(dbUrl) && /@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const psqlFile = (...file) => execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q', '-At',
  '-c', 'SET client_min_messages TO warning', '-f', path.join(repoRoot, ...file)], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
const MIGRATION = ['migrations', '038_decision_notified_at.sql'];
const RESEND = 'https://api.resend.com/emails';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('Postgres: aviso de decisão por e-mail', {
  skip: localTestDb ? false : 'Defina DECISION_NOTICE_TEST_DATABASE_URL para um Postgres local descartável (nexus_decision_notice_test).',
  timeout: 120000
}, async (t) => {
  const { Client } = require('pg');
  const admin = new Client({ connectionString: dbUrl });
  await admin.connect();
  t.after(async () => { try { await admin.end(); } catch (_) { /* nada */ } });
  const q = async (sql, p) => (await admin.query(sql, p)).rows;
  await q('DROP SCHEMA IF EXISTS public CASCADE');
  await q('CREATE SCHEMA public');
  const files = fs.readdirSync(path.join(repoRoot, 'migrations')).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort();
  for (const f of files.filter((f) => f < '036')) psqlFile('migrations', f);
  psqlFile('scripts', 'sql', 'papel-do-app.sql');

  const appUrl = new URL(dbUrl);
  appUrl.username = 'nexus_app';
  appUrl.password = '';
  Object.assign(process.env, {
    DATABASE_URL: appUrl.toString(), DATABASE_SSL: 'disable', JWT_SECRET: 'teste-apenas-local', NODE_ENV: 'test',
    RESEND_API_KEY: 'chave-falsa', EMAIL_FROM: ''
  });
  delete process.env.MODERATION_ALERT_EMAIL;

  // O Resend de mentira. Como o de verdade, a mesma chave não entrega duas vezes.
  const realFetch = globalThis.fetch;
  let requests = [];
  let delivered = new Map();
  let answer = async () => ({ ok: true, status: 200 });
  globalThis.fetch = async (url, init) => {
    if (String(url) !== RESEND) return realFetch(url, init);
    const mail = { key: init.headers['Idempotency-Key'], ...JSON.parse(init.body) };
    requests.push(mail);
    const res = await answer(mail, () => { delivered.set(mail.key, mail); });
    if (res.ok) delivered.set(mail.key, mail);
    return res;
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const logs = [];
  for (const m of ['log', 'warn', 'error']) mock.method(console, m, (...a) => { logs.push(a.join(' ')); });
  t.after(() => mock.restoreAll());

  // O que as rotas disparam usa Date.now: aqui é sempre meio-dia, a hora que for.
  const startedAt = Date.now();
  const realNow = Date.now;
  mock.method(Date, 'now', () => Date.parse('2030-01-10T12:00:00Z') + (realNow() - startedAt));
  const jwt = require('jsonwebtoken');
  const bcrypt = require('bcryptjs');
  const app = require('../server');
  const { db } = require('../lib/db');
  const limits = require('../lib/email-limits');
  const { sendDecisionNotices, nightRetryMs, MESSAGE } = require('../lib/decision-notice');
  const { runMissionContextSweep } = require('../routes/notifications');
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });

  // 1 é a equipe; P publica; Q comenta no post de P; A denuncia; N não confirmou o e-mail.
  const [P, Q, A, N] = [7051, 7052, 7053, 7054];
  const hash = await bcrypt.hash('senha-de-teste', 4);
  const mailOf = (id) => `falso${id}@exemplo.test`;
  const user = (id, confirmed = true) => q(`INSERT INTO users (id, username, email, password, adult_confirmed_at, email_verified_at)
    VALUES ($1, $2, $3, $4, NOW(), $5)`, [id, `apelido${id}`, mailOf(id), hash, confirmed ? new Date() : null]);
  for (const id of [1, P, Q, A]) await user(id);
  await user(N, false);
  const leitura = (await q(`SELECT id FROM communities WHERE slug = 'leitura'`))[0].id;
  for (const u of [P, Q, A, N]) await q(`INSERT INTO community_members (community_id, user_id, rank) VALUES ($1, $2, '')`, [leitura, u]);
  const mission = (await q(`INSERT INTO missions (user_id, title, category, level, status, mode, area, duration_days, proof_mode, started_at, ends_at)
    VALUES ($1, 'Ler', 'estudo', 'iniciante', 'active', 'solo', 'mente', 30, 'self_report', NOW() - INTERVAL '10 days', NOW() + INTERVAL '20 days') RETURNING id`, [A]))[0].id;
  await q('INSERT INTO checkins (mission_id, user_id, day_number, completed) SELECT $1, $2, d, true FROM generate_series(1, 7) d', [mission, A]);
  const post = async (u = P) => (await q('INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [leitura, u, 'texto-secreto']))[0].id;
  const comment = async (p, u = P) => (await q('INSERT INTO community_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [p, u, 'texto-secreto']))[0].id;
  const turma = (await q(`INSERT INTO communities (name, slug, category, area, created_by) VALUES ('Turma', 'turma', 'x', 'mente', $1) RETURNING id`, [P]))[0].id;
  const duo = (await q(`INSERT INTO missions (user_id, partner_id, title, category, level, status, mode, area, duration_days, proof_mode, started_at, ends_at, pair_started_at)
    VALUES ($1, $2, 'Ler', 'estudo', 'iniciante', 'active', 'parceiro', 'mente', 30, 'self_report', NOW() - INTERVAL '10 days', NOW() + INTERVAL '20 days', NOW() - INTERVAL '10 days') RETURNING id`, [P, A]))[0].id;
  const message = async () => (await q('INSERT INTO messages (mission_id, sender_id, content) VALUES ($1, $2, $3) RETURNING id', [duo, P, 'texto-secreto']))[0].id;

  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const call = async (method, p, who, body, status = 200) => {
    const r = await realFetch(`http://127.0.0.1:${server.address().port}/api${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt.sign({ userId: who, pv: 0 }, process.env.JWT_SECRET)}` },
      body: JSON.stringify(body || {})
    });
    const text = await r.text();
    assert.equal(r.status, status, text);
    return JSON.parse(text);
  };
  const report = (id, reason = 'spam') => call('POST', `/communities/leitura/posts/${id}/report`, A, { reason }, 201);
  const removePost = (id, status) => call('DELETE', `/communities/admin/posts/${id}`, 1, { rule: 2 }, status);
  // Uma decisão já gravada, sem passar por rota: nenhum envio começa sozinho.
  let item = 900000;
  const decide = async (u, { ago = '0 minutes', reverted = false, measure = 'hidden' } = {}) => {
    item += 1;
    return (await q(`INSERT INTO moderation_decisions (user_id, measure, item_kind, item_id, rule, from_report, automatic, decided_at, reverted_at)
      VALUES ($1, $2, 'post', $3, 2, true, false, NOW() - $4::interval, CASE WHEN $5 THEN NOW() END) RETURNING id`, [u, measure, item, ago, reverted]))[0].id;
  };
  const pending = async () => (await q('SELECT id FROM moderation_decisions WHERE notified_at IS NULL ORDER BY id')).map((r) => r.id);
  const to = () => requests.map((r) => r.to[0]).sort();
  // Espera o trabalho em curso acabar (nenhuma conexão ocupada, duas vezes
  // seguidas), em vez de um tempo fixo: numa máquina lenta a marca demora.
  const idle = async () => {
    for (let i = 0, free = 0; i < 500 && free < 2; i += 1) {
      await pause(20);
      free = db.idleCount === db.totalCount && !db.waitingCount ? free + 1 : 0;
    }
  };
  // sending: o envio ainda está no meio, não esperar por ele.
  const until = async (count, { sending = false } = {}) => {
    for (let i = 0; i < 250 && requests.length < count; i += 1) await pause(20);
    if (!sending) await idle();
    assert.equal(requests.length, count, JSON.stringify(requests));
  };
  // O relógio do aviso nunca é o de verdade: um dia fixo de janeiro, em que Lisboa
  // é igual a UTC. Cada teste da última rodada usa o seu dia.
  const lisbon = (time, day = 15) => Date.parse(`2030-01-${day}T${time}Z`);
  const noon = () => lisbon('12:00:00');
  const run = (options = {}) => sendDecisionNotices({ now: noon, ...options });
  const reset = async ({ rows = true } = {}) => {
    await idle();
    if (rows) await q('TRUNCATE moderation_decisions, report_outcomes, community_post_reports, community_comment_reports, message_reports, content_reports');
    await q('UPDATE users SET suspended_at = NULL');
    await q('UPDATE communities SET hidden_at = NULL, restored_at = NULL');
    requests = [];
    delivered = new Map();
    logs.length = 0;
    answer = async () => ({ ok: true, status: 200 });
    limits.resetForTests();
  };

  await t.test('sem a 036 e sem a 038: nada sai, nada quebra, sem log', async () => {
    const urgent = await post();
    await report(urgent, 'perigoso');
    assert.ok((await q('SELECT hidden_at FROM community_posts WHERE id = $1', [urgent]))[0].hidden_at);
    await run();
    psqlFile('migrations', '036_moderation_decisions.sql');
    const id = await post();
    await removePost(id);
    await decide(Q);
    await runMissionContextSweep();
    await until(0);
    assert.deepEqual(logs, []);
  });

  await t.test('a migração: duas vezes; decisão de antes dela nunca gera e-mail; o app grava a marca', async () => {
    assert.match(psqlFile('scripts', 'sql', '038-antes.sql'), /036_moderation_decisions\n0\n/);
    psqlFile(...MIGRATION);
    assert.match(psqlFile('scripts', 'sql', '038-depois.sql'), /^1\n5\|2\|0\n\nnexus_app\|t\|t\n/);
    const fresh = await decide(Q);
    psqlFile(...MIGRATION);
    assert.deepEqual(await pending(), [fresh], 'rodar de novo não apaga o que falta avisar');
    await q('DELETE FROM moderation_decisions WHERE id = $1', [fresh]);
    await run();
    assert.deepEqual([requests, await pending()], [[], []]);
    await reset();
  });

  await t.test('cada medida avisa a pessoa, depois da resposta; quem comentou no post apagado também', async () => {
    const measures = {
      'post apagado': [async () => { const id = await post(); await comment(id, Q); await comment(id, P); await removePost(id); }, [mailOf(P), mailOf(Q)]],
      'comentário apagado': [async () => call('DELETE', `/communities/admin/comments/${await comment(await post(Q))}`, 1, { rule: 2 }), [mailOf(P)]],
      'mensagem apagada': [async () => {
        const id = await message();
        await call('POST', `/messages/${id}/report`, A, { reason: 'ofensa' }, 201);
        const [r] = await q('SELECT id FROM message_reports WHERE message_id = $1', [id]);
        await call('POST', `/messages/admin/reports/${r.id}/delete-message`, 1, { rule: 2 });
      }, [mailOf(P)]],
      'comunidade escondida': [async () => {
        await call('POST', '/content-reports', A, { kind: 'community', id: turma, reason: 'spam' }, 201);
        await call('POST', `/content-reports/admin/community/${turma}/hide`, 1, { rule: 2 });
      }, [mailOf(P)]],
      'comunidade escondida sozinha': [async () => call('POST', '/content-reports', A, { kind: 'community', id: turma, reason: 'perigoso' }, 201), [mailOf(P)]],
      'post escondido sozinho': [async () => report(await post(), 'perigoso'), [mailOf(P)]],
      'comentário escondido sozinho': [async () => {
        const id = await post(Q);
        await call('POST', `/communities/leitura/posts/${id}/comments/${await comment(id)}/report`, A, { reason: 'perigoso' }, 201);
      }, [mailOf(P)]],
      'conta suspensa': [async () => {
        const id = await post();
        await report(id);
        await call('POST', '/users/admin/suspensions', 1, { kind: 'post', id, rule: 2 });
      }, [mailOf(P)]]
    };
    for (const [name, [act, people]] of Object.entries(measures)) {
      await act();
      await until(people.length);
      assert.deepEqual(to(), people, name);
      assert.deepEqual(await pending(), [], name);
      // O mesmo e-mail em todas: nada diz a medida, a regra, o conteúdo nem a denúncia.
      for (const { key, ...mail } of requests) {
        assert.deepEqual(mail, { from: 'Nexus <ola@mail.nexusnew.lol>', to: mail.to, subject: MESSAGE.subject, html: MESSAGE.html, text: MESSAGE.text }, name);
        assert.match(key, /^decisao-[0-9a-f]{64}$/);
      }
      assert.doesNotMatch(logs.join('\n'), /@|apelido|secreto|705\d/);
      await run();
      assert.equal(requests.length, people.length, `${name}: não repete`);
      await reset();
    }
  });

  await t.test('o texto: link sem token, e nenhuma palavra que diga o que houve', () => {
    const all = `${MESSAGE.subject} ${MESSAGE.html} ${MESSAGE.text}`;
    assert.doesNotMatch(all, /den[úu]nci|suspen|apag|escond|remov|regra|equipe|autom[áa]tic|miss[ãa]o|post|coment/i);
    assert.deepEqual([...new Set(all.match(/https?:[^"\s<]+/g))], ['https://nexusnew.lol/nexus-v2/decisoes.html']);
  });

  await t.test('a resposta não espera o e-mail, e a falha dele não desfaz a medida', async () => {
    let free;
    let answered = false;
    // Nunca fica preso: como o envio de verdade, desiste depois de um tempo.
    answer = () => new Promise((r) => { free = () => { answered = true; r({ ok: false, status: 500 }); }; setTimeout(free, 1500); });
    const id = await post();
    await removePost(id);
    assert.equal(answered, false, 'a resposta saiu com o e-mail ainda no meio');
    await until(1, { sending: true });
    // Com o envio no meio, a equipe e a pessoa continuam sem esperar por ele.
    await call('DELETE', `/communities/admin/posts/${await post(Q)}`, 1, { rule: 2 });
    free();
    await until(2, { sending: true });
    free();
    await idle();
    assert.equal((await q('SELECT 1 FROM community_posts WHERE id = $1', [id])).length, 0);
    assert.equal((await pending()).length, 2);
    // A rotina de hora em hora manda o que ficou.
    answer = async () => ({ ok: true, status: 200 });
    await runMissionContextSweep();
    assert.deepEqual([(await pending()).length, delivered.size], [0, 2]);
    await reset();
  });

  await t.test('sem a chave do Resend: nada sai; com ela depois, o pendente sai', async () => {
    await decide(P);
    for (const RESEND_API_KEY of [undefined, '', '  ']) await run({ env: { RESEND_API_KEY } });
    assert.deepEqual([requests.length, (await pending()).length, logs], [0, 1, []]);
    await run();
    assert.equal(requests.length, 1);
    await reset();
  });

  await t.test('várias pendentes viram um e-mail; a seguinte espera 1 hora, e 15 minutos à noite', async () => {
    for (let i = 0; i < 4; i += 1) await decide(P);
    await run();
    assert.deepEqual([to(), await pending()], [[mailOf(P)], []]);
    const next = await decide(P);
    await run();
    assert.deepEqual([requests.length, await pending()], [1, [next]]);
    // Dez decisões seguidas às 22h30: nenhum e-mail a mais antes de 15 minutos.
    for (let i = 0; i < 10; i += 1) {
      await decide(P);
      await run({ now: () => lisbon('22:30:00') });
    }
    assert.equal(requests.length, 1);
    await q(`UPDATE moderation_decisions SET notified_at = notified_at - INTERVAL '16 minutes'`);
    await run();
    assert.equal(requests.length, 1, 'de dia, 16 minutos não bastam');
    await run({ now: () => lisbon('22:30:00') });
    assert.deepEqual([requests.length, await pending()], [2, []]);
    const later = await decide(P);
    await q(`UPDATE moderation_decisions SET notified_at = notified_at - INTERVAL '61 minutes' WHERE id <> $1`, [later]);
    await run();
    assert.equal(requests.length, 3);
    await reset();
  });

  await t.test('à noite, o que ficou sai sozinho antes da meia-noite, uma vez, sem a rotina de hora em hora', async () => {
    const minutes = (time) => { const ms = nightRetryMs(lisbon(time)); return ms === null ? null : Math.round(ms / 60000); };
    assert.deepEqual(['12:00:00', '21:59:59', '22:00:00', '23:43:00', '23:50:00', '23:58:00', '23:59:30'].map(minutes),
      [null, null, 15, 15, 8, 0, 0]);
    // O relógio de mentira anda com o de verdade, a partir de 23h57m57s.
    const start = Date.now();
    const late = () => lisbon('23:57:57') + (Date.now() - start);
    await decide(P);
    await run({ now: late });
    await decide(P);
    await run({ now: late });
    assert.equal(requests.length, 1);
    await pause(3500);
    await until(2);
    assert.deepEqual([requests.length, await pending()], [2, []], 'a última rodada não espera');
    // Depois dela, a espera volta: uma sequência não vira uma fila de e-mails.
    for (let i = 0; i < 5; i += 1) { await decide(P); await run({ now: late }); }
    assert.equal(requests.length, 2);
    assert.equal(nightRetryMs(late()), null, 'a última já foi');
    await reset();
    // Com o Resend fora à noite, também tenta sozinho.
    const again = Date.now();
    const next = () => lisbon('23:57:57', 16) + (Date.now() - again);
    answer = async () => ({ ok: requests.length > 1, status: 503 });
    await decide(P);
    await run({ now: next });
    await pause(3500);
    await until(2);
    assert.deepEqual([requests.length, await pending()], [2, []]);
    await reset();
  });

  await t.test('a rodada que atravessa as 23h58 com alguém pendente ainda faz a última', async () => {
    let at = lisbon('23:57:59', 17);
    answer = async () => {
      if (requests.length > 1) return { ok: true, status: 200 };
      at = lisbon('23:58:01', 17);
      return { ok: false, status: 503 };
    };
    await decide(P);
    await run({ now: () => at });
    assert.equal(requests.length, 1);
    await until(2);
    assert.deepEqual(await pending(), []);
    await reset();
  });

  await t.test('um temporizador só, mesmo com várias rodadas à noite', async () => {
    answer = async () => ({ ok: false, status: 503 });
    await decide(P);
    const start = Date.now();
    const late = () => lisbon('23:57:58', 18) + (Date.now() - start);
    for (let i = 0; i < 3; i += 1) await run({ now: late });
    assert.equal(requests.length, 3);
    await until(4).catch(() => {});
    await pause(3000);
    assert.equal(requests.length, 4, 'as três rodadas armaram uma tentativa só');
    await reset();
  });

  await t.test('o temporizador da noite não segura o processo aberto', async () => {
    await decide(P);
    // Falha às 22h30: arma 15 minutos. O processo tem de sair sozinho bem antes.
    const out = execFileSync(process.execPath, ['-e', `
      globalThis.fetch = async () => ({ ok: false, status: 503 });
      console.log = console.warn = () => {};
      const { db } = require('./lib/db');
      const now = () => Date.parse('2030-01-15T22:30:00Z');
      require('./lib/decision-notice').sendDecisionNotices({ now }).then(() => db.end()).then(() => process.stdout.write('fim'));
    `], { cwd: repoRoot, encoding: 'utf8', timeout: 10000 });
    assert.equal(out, 'fim');
    await reset();
  });

  // Decisão do dono do projeto em 29/12/2026.
  await t.test('na pausa de crise o e-mail sai na mesma hora, e é igual para todos', async () => {
    await q(`UPDATE users SET reminders_paused_until = NOW() + INTERVAL '20 hours' WHERE id = $1`, [P]);
    await decide(P);
    await decide(Q);
    await run();
    await q('UPDATE users SET reminders_paused_until = NULL');
    assert.deepEqual(to(), [mailOf(P), mailOf(Q)]);
    const [one, two] = requests.map(({ to: _to, key: _key, ...mail }) => mail);
    assert.deepEqual(one, two);
    await reset();
  });

  await t.test('aviso vencido: a contagem vai uma vez para o log, e não repete', async () => {
    await decide(P, { ago: '73 hours' });
    await decide(N, { ago: '80 hours' });
    await decide(Q, { ago: '73 hours', reverted: true });
    await decide(N, { ago: '71 hours' });
    await run();
    await run();
    assert.deepEqual([requests, logs], [[], ['Aviso de decisão: {"enviados":0,"falhou":0,"vencidas":2,"vencidas_sem_email_confirmado":1}']]);
    await reset();
  });

  await t.test('o servidor desliga no meio da rodada: termina o e-mail em curso e deixa o resto pendente', async () => {
    await decide(P, { ago: '2 minutes' });
    const left = await decide(Q, { ago: '1 minute' });
    const out = execFileSync(process.execPath, ['-e', `
      const { db, closeDb } = require('./lib/db');
      let n = 0;
      let closed;
      globalThis.fetch = async () => { n += 1; closed = closeDb(); return { ok: true, status: 200 }; };
      console.log = () => {};
      require('./lib/decision-notice').sendDecisionNotices().then(() => closed).then(() => process.stdout.write(String(n)));
    `], { cwd: repoRoot, encoding: 'utf8', timeout: 10000 });
    assert.deepEqual([out, await pending()], ['1', [left]]);
    await reset();
  });

  await t.test('duas rodadas juntas, no mesmo servidor e em dois servidores: um e-mail por pessoa', async () => {
    answer = async () => { await pause(300); return { ok: true, status: 200 }; };
    await decide(P);
    await decide(Q);
    // Outro processo, com o próprio Resend de mentira: conta o que ele mandou.
    const other = spawn(process.execPath, ['-e', `
      let n = 0;
      globalThis.fetch = async () => { n += 1; await new Promise((r) => setTimeout(r, 300)); return { ok: true, status: 200 }; };
      const { sendDecisionNotices } = require('./lib/decision-notice');
      const { db } = require('./lib/db');
      console.log = () => {};
      process.stdout.write('pronto;');
      process.stdin.once('data', async () => { await sendDecisionNotices(); process.stdout.write(String(n)); await db.end(); process.exit(0); });
    `], { cwd: repoRoot, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    const ready = new Promise((r) => other.stdout.on('data', (d) => { out += d; if (out.includes(';')) r(); }));
    const closed = new Promise((r) => other.on('close', r));
    await ready;
    other.stdin.write('vai');
    await Promise.all([run(), run(), run(), closed]);
    assert.equal(requests.length + Number(out.split(';')[1]), 2, out);
    assert.deepEqual(await pending(), []);
    assert.equal((await q(`SELECT COUNT(*)::int n FROM pg_locks l JOIN pg_database b ON b.oid = l.database WHERE l.locktype = 'advisory' AND b.datname = current_database()`))[0].n, 0, 'a trava foi solta');
    await reset();
  });

  await t.test('uma decisão que chega no meio da rodada sai na mesma hora', async () => {
    let first = true;
    answer = async () => {
      if (first) {
        first = false;
        run();
      }
      return { ok: true, status: 200 };
    };
    await decide(P);
    const going = run();
    await going;
    await decide(Q);
    await run();
    assert.deepEqual(to(), [mailOf(P), mailOf(Q)]);
    // O pedido no meio não se perde: a decisão gravada enquanto a última pessoa
    // era avisada sai na volta seguinte da mesma rodada.
    await reset();
    let late = null;
    const query = db.connect;
    await decide(P);
    db.connect = async function connect(...args) {
      const client = await query.apply(db, args);
      const original = client.query;
      client.query = async function wrapped(sql, params) {
        const res = await original.call(client, sql, params);
        if (!late && /array_agg/.test(sql) && !res.rows.length) {
          late = await decide(Q);
          run();
        }
        return res;
      };
      const release = client.release;
      client.release = (err) => { client.query = original; client.release = release; return release.call(client, err); };
      return client;
    };
    try { await run(); } finally { db.connect = query; }
    assert.deepEqual([to(), await pending()], [[mailOf(P), mailOf(Q)], []]);
    await reset();
  });

  await t.test('não avisa: desfeita, conta excluída, e-mail não confirmado, vencida', async () => {
    await decide(P, { reverted: true });
    await user(7060);
    await decide(7060);
    assert.equal((await call('DELETE', '/users/me', 7060, { password: 'senha-de-teste' })).deleted, true);
    await decide(N);
    await decide(Q, { ago: '73 hours' });
    await run();
    assert.deepEqual(requests, []);
    // Confirmou dentro do prazo: recebe. Quase vencida: ainda sai.
    await q('UPDATE users SET email_verified_at = NOW() WHERE id = $1', [N]);
    await decide(Q, { ago: '71 hours' });
    await run();
    assert.deepEqual(to(), [mailOf(Q), mailOf(N)].sort());
    await q('UPDATE users SET email_verified_at = NULL WHERE id = $1', [N]);
    await reset();
    // Desfeita de verdade, pela equipe, com o Resend fora.
    answer = async () => ({ ok: false, status: 503 });
    const id = await post();
    await report(id);
    await call('POST', '/users/admin/suspensions', 1, { kind: 'post', id, rule: 2 });
    await until(1);
    await call('DELETE', `/users/admin/suspensions/${require('../lib/suspension').suspensionReference(P)}`, 1);
    await idle();
    requests = [];
    answer = async () => ({ ok: true, status: 200 });
    await run();
    assert.deepEqual(requests, []);
    await reset();
  });

  await t.test('desfeita ou conta excluída enquanto outra pessoa é avisada: não sai', async () => {
    await user(7061);
    await decide(P, { ago: '3 minutes' });
    const undone = await decide(Q, { ago: '2 minutes' });
    await decide(7061, { ago: '1 minute' });
    answer = async () => {
      await q('UPDATE moderation_decisions SET reverted_at = NOW() WHERE id = $1', [undone]);
      await call('DELETE', '/users/me', 7061, { password: 'senha-de-teste' });
      return { ok: true, status: 200 };
    };
    await run();
    assert.deepEqual(to(), [mailOf(P)]);
    await reset();
  });

  await t.test('cota do dia cheia: o resto fica pendente, na ordem, e sai no dia seguinte', async () => {
    const people = Array.from({ length: 12 }, (_, i) => 7100 + i);
    for (const [i, u] of people.entries()) { await user(u); await decide(u, { ago: `${60 - i} minutes` }); }
    await run();
    assert.deepEqual(to(), people.slice(0, 10).map(mailOf));
    assert.equal((await pending()).length, 2);
    assert.deepEqual(logs, ['Aviso de decisão: {"enviados":10,"falhou":0,"parou":"cota"}']);
    await run();
    assert.equal(requests.length, 10);
    await run({ now: () => noon() + 24 * 60 * 60 * 1000 });
    assert.deepEqual([to(), await pending()], [people.map(mailOf), []]);
    await reset();
  });

  await t.test('falha do Resend: tenta de novo; o serviço fora para a rodada; um endereço ruim não prende os outros', async () => {
    await decide(P, { ago: '2 minutes' });
    await decide(Q, { ago: '1 minute' });
    for (const status of [500, 429, 401]) {
      answer = async () => ({ ok: false, status });
      await run();
    }
    answer = async () => { throw new TypeError(mailOf(P)); };
    await run();
    assert.deepEqual([to(), (await pending()).length], [Array(4).fill(mailOf(P)), 2]);
    assert.deepEqual([...new Set(logs)], ['E-mail não enviado: http_500', 'Aviso de decisão: {"enviados":0,"falhou":1,"parou":"envio"}',
      'E-mail não enviado: http_429', 'E-mail não enviado: http_401', 'E-mail não enviado: network']);
    answer = async (mail) => ({ ok: mail.to[0] !== mailOf(P), status: 422 });
    await run();
    assert.equal((await q('SELECT user_id FROM moderation_decisions WHERE notified_at IS NULL')).map((r) => r.user_id).join(), String(P));
    // Recusado não gasta a cota: 30 recusas depois, ainda sai.
    for (let i = 0; i < 30; i += 1) await run();
    answer = async () => ({ ok: true, status: 200 });
    await run();
    assert.deepEqual(await pending(), []);
    await reset();
  });

  await t.test('o e-mail saiu mas a resposta ou a marca se perdeu: a nova tentativa leva a mesma chave', async () => {
    await decide(P);
    answer = async (_mail, arrived) => { arrived(); throw Object.assign(new Error('x'), { name: 'AbortError' }); };
    await run();
    assert.equal((await pending()).length, 1);
    answer = async () => ({ ok: true, status: 200 });
    // Agora a marca falha no banco.
    await q(`CREATE FUNCTION falha() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'x'; END $f$`);
    await q('CREATE TRIGGER falha BEFORE UPDATE ON moderation_decisions FOR EACH ROW EXECUTE FUNCTION falha()');
    await run();
    await q('DROP FUNCTION falha() CASCADE');
    assert.ok(logs.includes('Aviso de decisão não enviado: P0001'), logs.join('\n'));
    // A trava não ficou presa: a rodada seguinte funciona.
    await run();
    assert.deepEqual([requests.length, delivered.size, await pending()], [3, 1, []]);
    // Uma decisão nova é outro e-mail; outra pessoa, outra chave.
    await q('UPDATE moderation_decisions SET notified_at = NULL');
    await decide(P);
    await decide(Q);
    await run();
    assert.equal(delivered.size, 3);
    await reset();
  });

  await t.test('a volta (só no ensaio) e de novo', async () => {
    psqlFile('scripts', 'sql', '038-volta-so-ensaio.sql');
    await decide(P);
    await run();
    psqlFile(...MIGRATION);
    await run();
    assert.deepEqual([requests, logs], [[], []]);
  });
});
