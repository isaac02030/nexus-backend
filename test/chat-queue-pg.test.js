// Agir nas denúncias do chat no Postgres real: ignorar, apagar a mensagem para
// os dois, aviso por e-mail, casos negados e pedidos ao mesmo tempo (denúncia nova, exclusão de conta).
// Pulado sem CHAT_QUEUE_TEST_DATABASE_URL apontando para um banco LOCAL e
// descartável (nexus_chat_queue_test; o esquema é recriado).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.CHAT_QUEUE_TEST_DATABASE_URL || '';
const localTestDb = /\/nexus_chat_queue_test$/.test(dbUrl) && /@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const psqlFile = (file) => execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
  '-c', 'SET client_min_messages TO warning', '-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });

test('Postgres: agir nas denúncias do chat', {
  skip: localTestDb ? false : 'Defina CHAT_QUEUE_TEST_DATABASE_URL para um Postgres local descartável (nexus_chat_queue_test).',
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

  // 1 é a equipe. 1041 e 1042 formam o Duo; 1043 é de fora.
  const [ANA, BIA, FORA] = [1041, 1042, 1043];
  const pessoa = (id) => q(`INSERT INTO users (id, username, email, password, adult_confirmed_at)
    VALUES ($1, $2, $3, 'x', NOW()) ON CONFLICT DO NOTHING`, [id, `apelido${id}`, `falso${id}@exemplo.test`]);
  for (const id of [1, ANA, BIA, FORA]) await pessoa(id);
  const novoDuo = async (dono, par) => (await q(`INSERT INTO missions
    (user_id, partner_id, title, category, status, mode, started_at, pair_started_at)
    VALUES ($1, $2, 't', 'c', 'active', 'parceiro', NOW() - INTERVAL '9 days', NOW() - INTERVAL '9 days') RETURNING id`,
  [dono, par]))[0].id;
  const missao = await novoDuo(ANA, BIA);
  const nova = async (quem, texto, onde = missao) => (await q(
    'INSERT INTO messages (mission_id, sender_id, content) VALUES ($1, $2, $3) RETURNING id', [onde, quem, texto]))[0].id;

  const app = express();
  app.use(express.json());
  app.use('/api/messages', require('../routes/messages'));
  app.use('/api/communities', require('../routes/communities'));
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const call = async (method, p, user, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/messages${p}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(user ? { Authorization: `Bearer ${jwt.sign({ userId: user }, process.env.JWT_SECRET)}` } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: r.status, body: await r.json() };
  };
  const denunciar = (quem, mensagem, reason, details) => call('POST', `/${mensagem}/report`, quem, { reason, details });
  const fila = async () => (await call('GET', '/admin/reports', 1)).body.reports;
  const daMensagem = async (id) => (await fila()).filter((r) => r.message_id === id).map((r) => r.id);
  const agir = (id, acao, quem = 1) => call('POST', `/admin/reports/${id}/${acao}`, quem, { rule: 2 });
  const conversa = async (quem) => (await call('GET', `/${missao}`, quem)).body.messages.map((m) => m.id);
  const n = async (sql, p) => (await q(`SELECT COUNT(*)::int n FROM ${sql}`, p))[0].n;
  const denunciada = async (texto) => {
    const id = await nova(ANA, texto);
    assert.equal((await denunciar(BIA, id, 'ofensa')).status, 201);
    return { id, denuncia: (await daMensagem(id))[0] };
  };

  const limpa = await nova(ANA, 'Bom dia');
  const ruim = await denunciada('Ofensa');
  const outra = await denunciada('Outra');

  // Negado: sem login 401; comum 403 (nem quem escreveu, nem quem denunciou). Nada muda.
  for (const acao of ['dismiss', 'delete-message']) {
    assert.equal((await agir(ruim.denuncia, acao, null)).status, 401);
    for (const quem of [ANA, BIA, FORA]) assert.equal((await agir(ruim.denuncia, acao, quem)).status, 403);
    for (const id of [999999, 0, '-1', 'x', '99999999999']) assert.equal((await agir(id, acao)).status, 404, `${acao} ${id}`);
  }
  // Mensagem sem denúncia: não há denúncia dela para passar, e o id da mensagem não serve.
  const alta = (await q("SELECT setval('messages_id_seq', 5000) v"))[0];
  assert.ok(alta);
  const semDenuncia = await nova(ANA, 'Sem denúncia');
  assert.equal((await agir(semDenuncia, 'delete-message')).status, 404);
  assert.deepEqual(await conversa(BIA), [limpa, ruim.id, outra.id, semDenuncia]);
  assert.equal((await fila()).length, 2);

  // Ignorar: sai só esta denúncia, a mensagem fica para os dois. De novo, 404.
  const r1 = await agir(outra.denuncia, 'dismiss');
  assert.deepEqual([r1.status, r1.body], [200, { dismissed: true, report_id: outra.denuncia }]);
  for (const acao of ['dismiss', 'delete-message']) assert.equal((await agir(outra.denuncia, acao)).status, 404);
  assert.deepEqual(await daMensagem(outra.id), []);
  assert.deepEqual(await conversa(ANA), [limpa, ruim.id, outra.id, semDenuncia]);
  // A pessoa pode denunciar de novo, e volta para a fila com outro número.
  assert.equal((await denunciar(BIA, outra.id, 'spam')).status, 201);
  assert.notEqual((await daMensagem(outra.id))[0], outra.denuncia);

  // Duas denúncias da mesma mensagem: ignorar uma não esconde a outra.
  await q(`INSERT INTO message_reports (message_id, reporter_id, reason) VALUES ($1, $2, 'perigoso')`, [ruim.id, FORA]);
  const duas = await daMensagem(ruim.id);
  assert.equal(duas.length, 2);
  assert.equal((await agir(duas[0], 'dismiss')).status, 200);
  assert.deepEqual(await daMensagem(ruim.id), [duas[1]]);

  // Apagar: some para os dois, sem nada no lugar; as outras ficam. De novo, 404.
  const r2 = await agir(duas[1], 'delete-message');
  assert.deepEqual([r2.status, r2.body], [200, { deleted: true, report_id: duas[1] }]);
  for (const quem of [ANA, BIA]) assert.deepEqual(await conversa(quem), [limpa, outra.id, semDenuncia]);
  for (const acao of ['delete-message', 'dismiss']) assert.equal((await agir(duas[1], acao)).status, 404);
  assert.equal(await n('message_reports WHERE message_id = $1', [ruim.id]), 0);
  assert.equal((await denunciar(BIA, ruim.id, 'spam')).status, 404);

  // Dupla encerrada: a denúncia continua na fila e dá para agir.
  const tarde = await denunciada('Depois do fim');
  const tarde2 = await denunciada('Depois do fim 2');
  assert.equal((await call('POST', `/${missao}/block`, BIA)).status, 200);
  assert.deepEqual(await conversa(ANA), []);
  assert.equal((await agir(tarde.denuncia, 'delete-message')).status, 200);
  assert.equal((await agir(tarde2.denuncia, 'dismiss')).status, 200);
  assert.equal(await n('messages WHERE id = $1', [tarde.id]), 0);
  assert.equal(await n('messages WHERE id = $1', [tarde2.id]), 1);
  await q('DELETE FROM user_blocks');
  await q(`UPDATE missions SET mode = 'parceiro', partner_id = $2, pair_started_at = NOW() - INTERVAL '9 days' WHERE id = $1`, [missao, BIA]);

  // ---------- Pedidos ao mesmo tempo ----------
  // «devagar» deixa a denúncia 1,5 s no meio da gravação; apagar denúncias idem.
  await q(`CREATE FUNCTION devagar() RETURNS trigger LANGUAGE plpgsql AS
    $f$ BEGIN IF NEW.details = 'devagar' THEN PERFORM pg_sleep(1.5); END IF; RETURN NEW; END $f$`);
  await q('CREATE TRIGGER devagar AFTER INSERT ON message_reports FOR EACH ROW EXECUTE FUNCTION devagar()');
  const esperar = async (evento) => {
    for (let i = 0; i < 300; i += 1) {
      if (await n(`pg_stat_activity WHERE datname = current_database() AND (wait_event = $1 OR wait_event_type = $1)`, [evento])) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`ninguém chegou a esperar por ${evento}`);
  };
  await q('DELETE FROM message_reports');
  const comFora = async () => {
    const id = await nova(ANA, 'Corrida');
    return { id, denuncia: (await q(`INSERT INTO message_reports (message_id, reporter_id, reason)
      VALUES ($1, $2, 'spam') RETURNING id`, [id, FORA]))[0].id };
  };

  // Denúncia nova no meio de «ignorar»: só a antiga sai; a nova fica na fila.
  let c = await comFora();
  let andando = denunciar(BIA, c.id, 'perigoso', 'devagar');
  await esperar('PgSleep');
  assert.equal((await agir(c.denuncia, 'dismiss')).status, 200);
  assert.equal((await andando).status, 201);
  assert.equal((await daMensagem(c.id)).length, 1);

  // Denúncia nova no meio de «apagar»: apagar espera, e as duas saem com a mensagem.
  c = await comFora();
  andando = denunciar(BIA, c.id, 'spam', 'devagar');
  await esperar('PgSleep');
  assert.equal((await agir(c.denuncia, 'delete-message')).status, 200);
  assert.equal((await andando).status, 201);
  assert.equal(await n('messages WHERE id = $1', [c.id]), 0);
  assert.equal(await n('message_reports WHERE message_id = $1', [c.id]), 0);

  // A mensagem some enquanto a denúncia espera para gravar: 404 calmo, não erro.
  c = await comFora();
  await q('BEGIN');
  await q('DELETE FROM messages WHERE id = $1', [c.id]);
  andando = denunciar(BIA, c.id, 'spam');
  await esperar('Lock');
  await q('COMMIT');
  const sumiu = await andando;
  assert.deepEqual([sumiu.status, sumiu.body.error], [404, 'Mensagem não encontrada nesta conversa.']);

  // Dois toques ao mesmo tempo: um só vale.
  for (const [a, b] of [['delete-message', 'delete-message'], ['dismiss', 'dismiss'], ['dismiss', 'delete-message']]) {
    c = await comFora();
    const juntos = await Promise.all([agir(c.denuncia, a), agir(c.denuncia, b)]);
    assert.deepEqual(juntos.map((r) => r.status).sort(), [200, 404], `${a} e ${b}`);
    // Se ignorar venceu, a mensagem fica.
    const ignorou = a === 'dismiss' && (b === 'dismiss' || juntos[0].status === 200);
    assert.equal(await n('messages WHERE id = $1', [c.id]), ignorou ? 1 : 0, `${a} e ${b}`);
  }

  // Exclusão de conta no meio (de quem escreveu, dona da missão, e de quem
  // denunciou): sem impasse. A equipe espera, e a denúncia já saiu.
  const { ACCOUNT_DELETION_LOCK_SQL, deleteAccountData } = require('../lib/account-deletion');
  await q(`CREATE FUNCTION devagar_sair() RETURNS trigger LANGUAGE plpgsql AS
    $f$ BEGIN PERFORM pg_sleep(0.5); RETURN OLD; END $f$`);
  for (const acao of ['delete-message', 'dismiss']) {
    for (const quem of [1051, 1052]) {
      await pessoa(1051);
      await pessoa(1052);
      const duo = await novoDuo(1051, 1052);
      const id = await nova(1051, 'Vai sair', duo);
      assert.equal((await denunciar(1052, id, 'ofensa')).status, 201);
      const [denuncia] = await daMensagem(id);
      await q('CREATE TRIGGER devagar_sair AFTER DELETE ON message_reports FOR EACH ROW EXECUTE FUNCTION devagar_sair()');
      const sair = new Client({ connectionString: dbUrl });
      await sair.connect();
      await sair.query('BEGIN');
      await sair.query(ACCOUNT_DELETION_LOCK_SQL);
      await sair.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [quem]);
      const saida = deleteAccountData(sair, quem).then(() => sair.query('COMMIT'));
      await esperar('PgSleep');
      const [a, b] = await Promise.allSettled([saida, agir(denuncia, acao)]);
      await sair.end();
      assert.equal(a.status, 'fulfilled', String(a.reason || ''));
      assert.equal(b.value.status, 404, `${acao}, ${quem} saindo`);
      assert.equal(await n('users WHERE id = $1', [quem]), 0);
      assert.equal(await n('message_reports WHERE message_id = $1', [id]), 0);
      await q('DROP TRIGGER devagar_sair ON message_reports');
    }
  }

  // Trava presa além de 5 s: erro calmo, e nada foi apagado.
  c = await comFora();
  await q('BEGIN');
  await q(ACCOUNT_DELETION_LOCK_SQL);
  const presa = await agir(c.denuncia, 'delete-message');
  await q('ROLLBACK');
  assert.deepEqual([presa.status, presa.body], [500, { error: 'Não deu para concluir agora. Tente de novo daqui a pouco.' }]);
  assert.equal(await n('messages WHERE id = $1', [c.id]), 1);

  // ---------- Aviso por e-mail (lib/report-notice.js; envio simulado) ----------
  const { resetReportNotice } = require('../lib/report-notice');
  const { RESEND_URL } = require('../lib/email');
  const fetchReal = globalThis.fetch;
  const emails = [];
  let soltar = null;
  let responder = async () => ({ ok: true, status: 200 });
  globalThis.fetch = (url, init) => {
    if (url !== RESEND_URL) return fetchReal(url, init);
    emails.push(JSON.parse(init.body));
    return responder();
  };
  t.after(() => { globalThis.fetch = fetchReal; delete process.env.RESEND_API_KEY; delete process.env.MODERATION_ALERT_EMAIL; });
  process.env.RESEND_API_KEY = 'chave-falsa';
  const chegar = async (quantos) => {
    for (let i = 0; i < 100 && emails.length < quantos; i += 1) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(emails.length, quantos);
  };
  const area = (await q("SELECT id FROM communities WHERE slug = 'leitura'"))[0].id;
  const post = (await q('INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, $2, $3) RETURNING id',
    [area, ANA, 'Texto do post']))[0].id;
  const comentario = (await q('INSERT INTO community_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING id',
    [post, ANA, 'Texto do comentário']))[0].id;
  const lugares = [
    ['chat', `/${await nova(ANA, 'Texto do chat')}/report`],
    ['post', `/../communities/leitura/posts/${post}/report`],
    ['comentário', `/../communities/leitura/posts/${post}/comments/${comentario}/report`]
  ];
  const limpar = async () => {
    await q('DELETE FROM message_reports');
    await q('DELETE FROM community_post_reports');
    await q('DELETE FROM community_comment_reports');
    resetReportNotice();
    emails.length = 0;
  };
  const corpo = { reason: 'ofensa', details: 'Texto da observação' };

  // Sem a variável: a denúncia vale e nada é enviado.
  await limpar();
  for (const [nome, p] of lugares) assert.equal((await call('POST', p, BIA, corpo)).status, 201, nome);
  await chegar(0);

  process.env.MODERATION_ALERT_EMAIL = 'equipe@exemplo.test';
  for (const [nome, p] of lugares) {
    await limpar();
    // O Resend não responde: a pessoa recebe a resposta do mesmo jeito.
    responder = () => new Promise((r) => { soltar = () => r({ ok: true, status: 200 }); });
    assert.equal((await call('POST', p, BIA, corpo)).status, 201, nome);
    await chegar(1);
    assert.deepEqual(emails[0], { from: 'Nexus <ola@mail.nexusnew.lol>', to: ['equipe@exemplo.test'],
      subject: 'Nexus: há denúncia na fila', html: '<p>Abra a área da equipe.</p>', text: 'Abra a área da equipe.' }, nome);
    soltar();
    // Denúncia recusada (repetida ou de item que não existe) não avisa.
    resetReportNotice();
    assert.equal((await call('POST', p, BIA, corpo)).status, 409, nome);
    assert.equal((await call('POST', p.replace(/\/\d+\/report$/, '/999999/report'), BIA, corpo)).status, 404, nome);
    await chegar(1);
  }
  // As três na mesma hora: um e-mail só.
  await limpar();
  responder = async () => ({ ok: true, status: 200 });
  for (const [nome, p] of lugares) assert.equal((await call('POST', p, BIA, corpo)).status, 201, nome);
  await chegar(1);
  // Uma comum em cada lugar não cala a perigosa seguinte, venha de onde vier.
  for (const [nome, p] of lugares) {
    await limpar();
    const outro = lugares.find(([x]) => x !== nome)[1];
    assert.equal((await call('POST', outro, BIA, corpo)).status, 201);
    await chegar(1);
    assert.equal((await call('POST', p, BIA, { reason: 'perigoso' })).status, 201, nome);
    await chegar(2);
    assert.deepEqual(emails[1], emails[0], nome);
  }
  // O envio falha: a denúncia fica gravada.
  await limpar();
  responder = async () => { throw new TypeError('fetch failed'); };
  assert.equal((await call('POST', lugares[0][1], BIA, corpo)).status, 201);
  await chegar(1);
  assert.equal(await n('message_reports'), 1);

  // Sem a migração 011: 503 calmo.
  await q('DROP TABLE message_reports');
  for (const acao of ['dismiss', 'delete-message']) assert.equal((await agir(1, acao)).status, 503);
});
