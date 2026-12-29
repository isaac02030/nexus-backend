// Fila da equipe no Postgres real: comentários denunciados (escondidos e ainda
// visíveis), «ignorar» post visível, denúncia nova voltando à fila e casos negados.
// Pulado sem REPORTS_QUEUE_TEST_DATABASE_URL apontando para um banco LOCAL e
// descartável (nexus_reports_queue_test; o esquema é recriado).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.REPORTS_QUEUE_TEST_DATABASE_URL || '';
const localTestDb = /\/nexus_reports_queue_test$/.test(dbUrl) && /@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const psqlFile = (file) => execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
  '-c', 'SET client_min_messages TO warning', '-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });

test('Postgres: fila de denúncias da equipe', {
  skip: localTestDb ? false : 'Defina REPORTS_QUEUE_TEST_DATABASE_URL para um Postgres local descartável (nexus_reports_queue_test).',
  timeout: 120000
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
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });

  // 1 é a equipe. 1041 escreve; 1042 a 1045 denunciam. Só 1045 participa da área.
  const AUTOR = 1041;
  for (const id of [1, AUTOR, 1042, 1043, 1044, 1045]) {
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at)
             VALUES ($1, $2, $3, 'x', NOW())`, [id, `apelido${id}`, `falso${id}@exemplo.test`]);
  }
  const missao = (await q(`INSERT INTO missions (user_id, title, category, status, area, started_at)
    VALUES (1045, 't', 'c', 'active', 'mente', NOW() - INTERVAL '10 days') RETURNING id`))[0].id;
  await q(`INSERT INTO checkins (mission_id, user_id, day_number, completed)
    SELECT $1, 1045, dia, true FROM generate_series(1, 7) dia`, [missao]);
  const area = (await q(`SELECT id FROM communities WHERE slug = 'leitura'`))[0].id;
  const novoPost = async (texto) => (await q(
    'INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [area, AUTOR, texto]))[0].id;
  const novoComentario = async (post, texto) => (await q(
    'INSERT INTO community_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [post, AUTOR, texto]))[0].id;

  const app = express();
  app.use(express.json());
  app.use('/api/communities', require('../routes/communities'));
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const call = async (method, p, user, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/communities${p}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(user ? { Authorization: `Bearer ${jwt.sign({ userId: user }, process.env.JWT_SECRET)}` } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: r.status, body: await r.json() };
  };
  const denunciar = async (quem, post, comentario, reason, details) => {
    const alvo = comentario ? `/comments/${comentario}` : '';
    const r = await call('POST', `/leitura/posts/${post}${alvo}/report`, quem, { reason, details });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  };
  const fila = async () => (await call('GET', '/admin/comments', 1)).body.comments;
  const visiveis = async () => (await call('GET', '/admin/hidden-posts', 1)).body.pending;

  const post = await novoPost('Um post');
  const comum = await novoComentario(post, 'Comentário <b>com</b> spam');
  const perigoso = await novoComentario(post, 'Comentário perigoso');
  const limpo = await novoComentario(post, 'Comentário sem denúncia');

  assert.deepEqual(await fila(), []);
  await denunciar(1042, post, comum, 'spam', 'é propaganda');
  await denunciar(1045, post, perigoso, 'perigoso');

  // Negado: sem login 401, outra pessoa (nem o autor) 403, e nada muda.
  const rotas = [['GET', '/admin/comments'], ['POST', `/admin/comments/${comum}/restore`], ['DELETE', `/admin/comments/${comum}`]];
  for (const [m, p] of rotas) {
    assert.equal((await call(m, p)).status, 401, `${m} ${p}`);
    for (const quem of [AUTOR, 1042]) assert.equal((await call(m, p, quem)).status, 403, `${m} ${p}`);
  }

  // Perigoso primeiro (mesmo chegando depois); visível e escondido na mesma lista.
  let lista = await fila();
  assert.deepEqual(lista.map((c) => [c.id, c.hidden, c.priority, c.report_count]),
    [[perigoso, true, 'alta', 1], [comum, false, 'normal', 1]]);
  assert.equal(lista[1].content, 'Comentário <b>com</b> spam');
  assert.equal(lista[1].reports[0].reason, 'spam');
  assert.equal(lista[1].reports[0].details, 'é propaganda');
  assert.ok(lista[1].reports[0].created_at && lista[1].created_at);
  // Sem nome, apelido nem número de quem escreveu ou denunciou.
  assert.deepEqual(Object.keys(lista[0]).sort(), ['content', 'created_at', 'hidden', 'hidden_at', 'hidden_reason',
    'hidden_reason_label', 'id', 'priority', 'report_count', 'reports']);
  assert.deepEqual(Object.keys(lista[1].reports[0]).sort(), ['created_at', 'details', 'reason']);
  assert.doesNotMatch(JSON.stringify(lista), /apelido|falso|104[1-5]|user|author|reporter/);

  // Chegou denúncia depois que a lista abriu: 409, e nada some da fila.
  await denunciar(1043, post, comum, 'ofensa');
  assert.equal((await call('POST', `/admin/comments/${comum}/restore`, 1, { seen_reports: 1 })).status, 409);
  assert.equal((await fila()).find((c) => c.id === comum).report_count, 2);

  // Ignorar: sai da fila, continua visível; de novo 409; denúncia nova volta.
  const ignorado = await call('POST', `/admin/comments/${comum}/restore`, 1, { seen_reports: 2 });
  assert.deepEqual([ignorado.status, ignorado.body], [200, { restored: true, comment_id: comum }]);
  assert.deepEqual((await fila()).map((c) => c.id), [perigoso]);
  assert.equal((await call('POST', `/admin/comments/${comum}/restore`, 1)).status, 409);
  await denunciar(1044, post, comum, 'outro');
  lista = await fila();
  assert.deepEqual(lista.map((c) => [c.id, c.report_count]), [[perigoso, 1], [comum, 1]]);
  assert.deepEqual(lista[1].reports.map((r) => r.reason), ['outro']);

  // Quem denunciou apagou a conta: o escondido continua na fila, primeiro.
  await q('DELETE FROM community_comment_reports WHERE comment_id = $1', [perigoso]);
  assert.deepEqual((await fila()).map((c) => [c.id, c.priority, c.report_count]), [[perigoso, 'alta', 0], [comum, 'normal', 1]]);

  // Restaurar o escondido: volta para quem lê.
  assert.equal((await call('POST', `/admin/comments/${perigoso}/restore`, 1, { seen_reports: 0 })).status, 200);
  assert.equal((await q('SELECT hidden_at FROM community_comments WHERE id = $1', [perigoso]))[0].hidden_at, null);

  // Inexistente ou número inválido: 404. Sem denúncia: 409.
  for (const id of [999999, 0, 'x', '99999999999']) {
    assert.equal((await call('POST', `/admin/comments/${id}/restore`, 1)).status, 404);
    assert.equal((await call('DELETE', `/admin/comments/${id}`, 1, { rule: 2 })).status, 404);
  }
  assert.equal((await call('POST', `/admin/comments/${limpo}/restore`, 1)).status, 409);

  // Apagar: some com as denúncias; duas vezes, 404. Os outros ficam.
  assert.deepEqual((await call('DELETE', `/admin/comments/${comum}`, 1, { rule: 2 })).body, { deleted: true, comment_id: comum });
  assert.equal((await call('DELETE', `/admin/comments/${comum}`, 1, { rule: 2 })).status, 404);
  assert.equal((await q('SELECT COUNT(*)::int n FROM community_comment_reports WHERE comment_id = $1', [comum]))[0].n, 0);
  assert.equal((await q('SELECT COUNT(*)::int n FROM community_comments'))[0].n, 2);

  // Post ainda visível: ignorar, 409 sem novidade, e volta com denúncia nova.
  await denunciar(1042, post, null, 'spam');
  assert.deepEqual((await visiveis()).map((p) => p.id), [post]);
  await denunciar(1043, post, null, 'spam');
  assert.equal((await call('POST', `/admin/posts/${post}/restore`, 1, { seen_reports: 1 })).status, 409);
  assert.equal((await call('POST', `/admin/posts/${post}/restore`, 1, { seen_reports: 2 })).status, 200);
  assert.deepEqual(await visiveis(), []);
  assert.equal((await call('POST', `/admin/posts/${post}/restore`, 1)).status, 409);
  // A nova é «perigoso» de quem participa: esconde, e a lista antiga não restaura sem ler.
  await denunciar(1045, post, null, 'perigoso');
  assert.deepEqual(await visiveis(), []);
  const escondido = (await call('GET', '/admin/hidden-posts', 1)).body.posts[0];
  assert.deepEqual([escondido.id, escondido.reports.length], [post, 3]);
  assert.equal((await call('POST', `/admin/posts/${post}/restore`, 1, { seen_reports: 2 })).status, 409);
  assert.equal((await call('POST', `/admin/posts/${post}/restore`, 1, { seen_reports: 3 })).status, 200);

  // ---------- Pedidos ao mesmo tempo ----------
  // 1046 também participa da área; 1047 escreve e exclui a conta.
  for (const id of [1046, 1047]) {
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at)
             VALUES ($1, $2, $3, 'x', NOW())`, [id, `apelido${id}`, `falso${id}@exemplo.test`]);
  }
  const missao2 = (await q(`INSERT INTO missions (user_id, title, category, status, area, started_at)
    VALUES (1046, 't', 'c', 'active', 'mente', NOW() - INTERVAL '10 days') RETURNING id`))[0].id;
  await q(`INSERT INTO checkins (mission_id, user_id, day_number, completed)
    SELECT $1, 1046, dia, true FROM generate_series(1, 7) dia`, [missao2]);
  // Denúncia com «devagar» na observação fica 1,5 s no meio da gravação.
  await q(`CREATE FUNCTION devagar() RETURNS trigger LANGUAGE plpgsql AS
    $f$ BEGIN IF NEW.details = 'devagar' THEN PERFORM pg_sleep(1.5); END IF; RETURN NEW; END $f$`);
  for (const tabela of ['community_post_reports', 'community_comment_reports']) {
    await q(`CREATE TRIGGER devagar BEFORE INSERT ON ${tabela} FOR EACH ROW EXECUTE FUNCTION devagar()`);
  }
  const esperar = async (evento) => {
    for (let i = 0; i < 200; i += 1) {
      const n = (await q(`SELECT COUNT(*)::int n FROM pg_stat_activity
        WHERE datname = current_database() AND (wait_event = $1 OR wait_event_type = $1)`, [evento]))[0].n;
      if (n) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`ninguém chegou a esperar por ${evento}`);
  };
  const caminho = (alvo) => (alvo.comentario ? `/admin/comments/${alvo.comentario}` : `/admin/posts/${alvo.post}`);
  const naFila = async (alvo) => {
    if (alvo.comentario) return (await fila()).find((c) => c.id === alvo.comentario);
    const { posts, pending } = (await call('GET', '/admin/hidden-posts', 1)).body;
    const p = posts.concat(pending).find((x) => x.id === alvo.post);
    return p && { hidden: p.hidden !== false, report_count: p.reports.length };
  };
  const novoAlvo = async (comComentario) => {
    const p = await novoPost('Corrida');
    return { post: p, comentario: comComentario ? await novoComentario(p, 'Corrida') : null };
  };

  for (const comComentario of [false, true]) {
    const nome = comComentario ? 'comentário' : 'post';
    // Denúncia no meio, ignorar chega: ignorar espera, vê a nova e responde 409.
    for (const [quem, motivo, escondido2] of [[1045, 'perigoso', true], [1043, 'spam', false]]) {
      const alvo = await novoAlvo(comComentario);
      await denunciar(1042, alvo.post, alvo.comentario, 'spam');
      const emAndamento = denunciar(quem, alvo.post, alvo.comentario, motivo, 'devagar');
      await esperar('PgSleep');
      const r = await call('POST', `${caminho(alvo)}/restore`, 1, { seen_reports: 1 });
      await emAndamento;
      assert.equal(r.status, 409, `${nome}: ignorar durante a denúncia (${motivo})`);
      const item = await naFila(alvo);
      assert.deepEqual([item.hidden, item.report_count], [escondido2, 2], `${nome}: a denúncia nova fica na fila`);
    }
    // A denúncia começou antes, mas só grava depois de ignorar: volta para a fila.
    const alvo = await novoAlvo(comComentario);
    await denunciar(1042, alvo.post, alvo.comentario, 'spam');
    await q('BEGIN');
    await q('SELECT id FROM users WHERE id = 1043 FOR UPDATE');
    const atrasada = denunciar(1043, alvo.post, alvo.comentario, 'ofensa');
    await esperar('Lock');
    assert.equal((await call('POST', `${caminho(alvo)}/restore`, 1, { seen_reports: 1 })).status, 200);
    await q('COMMIT');
    await atrasada;
    const tabela = comComentario ? 'community_comment_reports WHERE comment_id' : 'community_post_reports WHERE post_id';
    assert.equal((await q(`SELECT COUNT(*)::int n FROM ${tabela} = $1`, [alvo.comentario || alvo.post]))[0].n, 2);
    const volta = await naFila(alvo);
    assert.ok(volta, `${nome}: a denúncia atrasada não pode sumir da fila`);
    assert.equal(volta.hidden, false);

    // Apagar durante a denúncia: as duas terminam, sem travar uma à outra.
    const some = await novoAlvo(comComentario);
    const ultima = denunciar(1043, some.post, some.comentario, 'spam', 'devagar');
    await esperar('PgSleep');
    assert.equal((await call('DELETE', `/admin/posts/${some.post}`, 1, { rule: 2 })).status, 200);
    await ultima;
    assert.equal((await q('SELECT COUNT(*)::int n FROM community_posts WHERE id = $1', [some.post]))[0].n, 0);
  }

  // Quem escreveu exclui a conta durante a denúncia que esconde: sem impasse
  // (antes, uma segurava as denúncias e a outra o comentário ou o post).
  const { deleteAccountData } = require('../lib/account-deletion');
  await q('DELETE FROM community_post_reports WHERE reporter_id = 1045');
  await q('DELETE FROM community_comment_reports WHERE reporter_id = 1045');
  for (const comComentario of [false, true]) {
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at)
             VALUES (1047, 'apelido1047', 'falso1047@exemplo.test', 'x', NOW()) ON CONFLICT DO NOTHING`);
    const alvo = await novoAlvo(comComentario);
    await q(`UPDATE ${comComentario ? 'community_comments' : 'community_posts'} SET user_id = 1047 WHERE id = $1`,
      [alvo.comentario || alvo.post]);
    await denunciar(1046, alvo.post, alvo.comentario, 'spam');
    const esconde = denunciar(1045, alvo.post, alvo.comentario, 'perigoso', 'devagar');
    await esperar('PgSleep');
    await q('BEGIN');
    const [saida, denuncia] = await Promise.allSettled([deleteAccountData(admin, 1047), esconde]);
    await q(saida.status === 'fulfilled' ? 'COMMIT' : 'ROLLBACK');
    assert.deepEqual([saida.status, denuncia.status], ['fulfilled', 'fulfilled'], String(saida.reason || denuncia.reason || ''));
    assert.equal((await q('SELECT COUNT(*)::int n FROM users WHERE id = 1047'))[0].n, 0);
  }

  await q("DELETE FROM community_posts WHERE content = 'Corrida'");

  // Limite: no máximo 100 por vez, como nos posts, com «perigoso» na frente.
  await q(`INSERT INTO community_comments (post_id, user_id, content)
           SELECT $1, $2, 'c' || n FROM generate_series(1, 105) n`, [post, AUTOR]);
  await q(`INSERT INTO community_comment_reports (comment_id, reporter_id, reason, created_at)
           SELECT id, 1042, 'spam', NOW() - INTERVAL '1 hour' FROM community_comments WHERE content ~ '^c[0-9]+$'`);
  await denunciar(1044, post, limpo, 'perigoso');
  lista = await fila();
  assert.equal(lista.length, 100);
  assert.equal(lista[0].id, limpo);
  assert.equal(lista[0].hidden, false);

  // Sem a migração 018: 503 calmo nas três rotas; os posts seguem funcionando.
  await q('DROP TABLE community_comment_supports, community_comment_reports, community_comments CASCADE');
  for (const [m, p] of rotas) assert.equal((await call(m, p, 1, m === 'DELETE' ? { rule: 2 } : undefined)).status, 503, `${m} ${p}`);
  assert.equal((await call('GET', '/admin/hidden-posts', 1)).status, 200);
});
