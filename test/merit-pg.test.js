// Mérito no Postgres real (PR D, achado do Argos): Rival e par por
// mission_matches não somam a missão do outro; Duo conta para os dois.
// Pulado sem MERIT_TEST_DATABASE_URL apontando para um banco LOCAL e
// descartável (nexus_merit_test; o esquema é recriado). Banco próprio: o
// node --test roda os arquivos em paralelo, e o teste da exclusão de conta
// recria o esquema do banco dele.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.MERIT_TEST_DATABASE_URL || '';
const localTestDb = /nexus_merit_test/.test(dbUrl)
  && /localhost|127\.0\.0\.1|\/var\/run\/postgresql|host=\//.test(dbUrl);
const repoRoot = path.join(__dirname, '..');

test('Postgres: missão do rival não é da pessoa (mérito, post e rolagem); Duo conta para os dois', {
  skip: localTestDb ? false : 'Defina MERIT_TEST_DATABASE_URL para um Postgres local descartável (nexus_merit_test).',
  timeout: 60000
}, async (t) => {
  const { Client } = require('pg');
  const admin = new Client({ connectionString: dbUrl });
  await admin.connect();
  t.after(async () => { try { await admin.end(); } catch (_) { /* nada */ } });
  await admin.query('DROP SCHEMA IF EXISTS public CASCADE');
  await admin.query('CREATE SCHEMA public');
  const files = fs.readdirSync(path.join(repoRoot, 'migrations')).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort();
  for (const f of files) {
    execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q', '-c', 'SET client_min_messages TO warning',
      '-f', path.join(repoRoot, 'migrations', f)], { stdio: ['ignore', 'pipe', 'pipe'] });
  }

  process.env.DATABASE_URL = dbUrl;
  process.env.DATABASE_SSL = 'disable';
  process.env.JWT_SECRET = 'teste-apenas-local';
  process.env.NODE_ENV = 'test';
  const jwt = require('jsonwebtoken');
  const express = require('express');
  const { db } = require('../lib/db');
  const { meritCountSql } = require('../lib/merit');
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });

  const q = (sql, p) => admin.query(sql, p);
  const names = ['rival1', 'rival2', 'dono', 'parceiro', 'par1', 'par2', 'solo'];
  for (let i = 0; i < names.length; i += 1) {
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES ($1,$2,$3,'x',NOW())`,
      [i + 1, names[i], `${names[i]}@exemplo.test`]);
  }
  const mission = async (user, partner, mode) => (await q(
    `INSERT INTO missions (user_id, partner_id, title, category, mode, status, duration_days)
     VALUES ($1, $2, 't', 'c', $3, 'completed', 30) RETURNING id`, [user, partner, mode])).rows[0].id;
  // Rival por convite (PR 38): cada um com a sua, partner_id cruzado, mode 'rival'.
  await mission(1, 2, 'rival');
  await mission(2, 1, 'rival');
  // Duo de verdade: uma missão só, dono e parceiro.
  await mission(3, 4, 'parceiro');
  // Par antigo por mission_matches (mode 'parceiro'), já encerrado: cada um com a sua.
  const a = await mission(5, 6, 'parceiro');
  const b = await mission(6, 5, 'parceiro');
  await q(`INSERT INTO mission_matches (mission_a_id, mission_b_id, mode, status) VALUES ($1, $2, 'parceiro', 'ended')`, [a, b]);
  await mission(7, null, 'solo');

  const count = async (id) => (await q(`SELECT ${meritCountSql('u.id')} AS n FROM users u WHERE u.id = $1`, [id])).rows[0].n;
  assert.deepEqual(await Promise.all([1, 2, 3, 4, 5, 6, 7].map(count)), [1, 1, 1, 1, 1, 1, 1]);

  // O ranking (consulta agregada) dá o mesmo número.
  const c = (await q(`SELECT id FROM communities WHERE slug = 'leitura'`)).rows[0].id;
  for (let id = 1; id <= 7; id += 1) {
    await q(`INSERT INTO community_members (community_id, user_id, created_at) VALUES ($1, $2, NOW()::timestamp - ($3 * INTERVAL '1 minute'))`, [c, id, 100 - id]);
  }
  const app = express();
  app.use(express.json());
  app.use('/api/communities', require('../routes/communities'));
  app.use('/api/missions', require('../routes/missions'));
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const ranking = async (id) => (await (await fetch(`${base}/api/communities/leitura/ranking`, {
    headers: { Authorization: `Bearer ${jwt.sign({ userId: id }, process.env.JWT_SECRET)}` }
  })).json());
  const r1 = await ranking(1);
  assert.deepEqual(r1.top.map((row) => [row.username, row.missions]), [['rival1', 1], ['rival2', 1], ['dono', 1]]);
  for (const id of [2, 4, 6]) {
    const r = await ranking(id);
    assert.equal(r.me.missions, 1, names[id - 1]);
    assert.equal(r.me.position, id, names[id - 1]); // empate: quem entrou antes vem antes
  }

  // ---- A missão do rival não libera o post nem a rolagem (mesma regra) ----
  // rival1 (8) tem uma missão ATIVA de Mente, com todo dia sendo dia da missão
  // e sem check-in hoje. rival2 (9) tem a dele, de Corpo, só às segundas: hoje
  // pode ser dia livre para ela. partner_id cruzado, mode 'rival'.
  await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES
           (8,'ativo1','ativo1@exemplo.test','x',NOW()), (9,'ativo2','ativo2@exemplo.test','x',NOW())`);
  const todayIso = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Lisbon', weekday: 'short' })
    .format(new Date()).replace(/Mon|Tue|Wed|Thu|Fri|Sat|Sun/, (d) => ({ Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 })[d]));
  const notToday = todayIso === 1 ? [2, 3, 4] : [todayIso % 7 + 1, (todayIso + 1) % 7 + 1, (todayIso + 2) % 7 + 1];
  await q(`INSERT INTO missions (user_id, partner_id, title, category, mode, status, area, started_at)
           VALUES (8, 9, 't', 'c', 'rival', 'active', 'mente', NOW() - INTERVAL '2 days')`);
  await q(`INSERT INTO missions (user_id, partner_id, title, category, mode, status, area, started_at, mission_weekdays)
           VALUES (9, 8, 't', 'c', 'rival', 'active', 'corpo', NOW() - INTERVAL '2 days', $1::smallint[])`, [notToday]);
  const corrida = (await q(`SELECT id FROM communities WHERE slug = 'corrida'`)).rows[0].id;
  await q(`INSERT INTO community_members (community_id, user_id) VALUES ($1, 8)`, [corrida]);
  await q(`INSERT INTO community_posts (community_id, user_id, content) VALUES ($1, 9, 'treino de hoje')`, [corrida]);
  const as8 = { Authorization: `Bearer ${jwt.sign({ userId: 8 }, process.env.JWT_SECRET)}`, 'Content-Type': 'application/json' };
  const post = await fetch(`${base}/api/communities/corrida/posts`, { method: 'POST', headers: as8, body: JSON.stringify({ content: 'uma dica' }) });
  const postBody = await post.json();
  assert.equal(post.status, 403, 'a área da missão do rival não libera o post');
  // Desde 30/11 a regra é «7 dias cumpridos numa missão da área»: a missão
  // de Corpo do rival não conta para o 8, mesmo com os dias dela cumpridos.
  assert.equal(postBody.code, 'participation_locked');
  assert.equal(postBody.days_done, 0);
  const feed = await (await fetch(`${base}/api/communities/corrida/posts`, { headers: as8 })).json();
  assert.equal(feed.continuous_scroll, false, 'o dia livre do rival não libera a rolagem');
  assert.equal(feed.page_size, 10);
  // ---- Par por mission_matches CONCLUÍDO (o par segue 'active', cruzado): 1 para cada ----
  await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES
           (10,'pa','pa@exemplo.test','x',NOW()), (11,'pb','pb@exemplo.test','x',NOW()),
           (12,'dono2','dono2@exemplo.test','x',NOW()), (13,'antigo','antigo@exemplo.test','x',NOW()),
           (14,'novo','novo@exemplo.test','x',NOW())`);
  const ma = await mission(10, 11, 'parceiro');
  const mb = await mission(11, 10, 'parceiro');
  await q(`INSERT INTO mission_matches (mission_a_id, mission_b_id, mode, status) VALUES ($1, $2, 'parceiro', 'active')`, [ma, mb]);
  assert.deepEqual([await count(10), await count(11)], [1, 1], 'par concluído não conta em dobro');

  // ---- Par antigo ENCERRADO com outra pessoa + Duo novo por convite ----
  // dono2 (12) teve par com antigo (13), encerrado (partner zerado); depois
  // novo (14) entrou por convite de Duo na MESMA missão.
  const antigo = (await q(`INSERT INTO missions (user_id, title, category, mode, status, duration_days)
                           VALUES (13, 't', 'c', 'solo', 'completed', 30) RETURNING id`)).rows[0].id;
  const doneDuo = await mission(12, 14, 'parceiro');
  await q(`INSERT INTO mission_matches (mission_a_id, mission_b_id, mode, status) VALUES ($1, $2, 'parceiro', 'ended')`, [doneDuo, antigo]);
  assert.deepEqual([await count(12), await count(13), await count(14)], [1, 1, 1], 'o parceiro novo conta 1');
  // Versão ativa: o parceiro novo posta (área da missão) e rola (dia livre dela).
  const antigoAtiva = (await q(`INSERT INTO missions (user_id, title, category, mode, status)
                                VALUES (13, 't', 'c', 'solo', 'active') RETURNING id`)).rows[0].id;
  const duoAtivo = (await q(`INSERT INTO missions (user_id, partner_id, title, category, mode, status, area, started_at, mission_weekdays)
                             VALUES (12, 14, 't', 'c', 'parceiro', 'active', 'corpo', NOW() - INTERVAL '2 days', $1::smallint[]) RETURNING id`, [notToday])).rows[0].id;
  await q(`INSERT INTO mission_matches (mission_a_id, mission_b_id, mode, status) VALUES ($1, $2, 'parceiro', 'ended')`, [duoAtivo, antigoAtiva]);
  await q(`INSERT INTO community_members (community_id, user_id) VALUES ($1, 14)`, [corrida]);
  // 7 dias cumpridos pelo parceiro na missão do Duo (dias 1 a 21; só os dias
  // da missão contam, e são 9 ou mais).
  await q(`INSERT INTO checkins (mission_id, user_id, day_number, completed)
           SELECT $1, 14, d, true FROM generate_series(1, 21) d`, [duoAtivo]);
  const as14 = { Authorization: `Bearer ${jwt.sign({ userId: 14 }, process.env.JWT_SECRET)}`, 'Content-Type': 'application/json' };
  const post14 = await fetch(`${base}/api/communities/corrida/posts`, { method: 'POST', headers: as14, body: JSON.stringify({ content: 'treino feito' }) });
  assert.equal(post14.status, 201, 'o parceiro do Duo novo posta');
  const feed14 = await (await fetch(`${base}/api/communities/corrida/posts`, { headers: as14 })).json();
  assert.equal(feed14.continuous_scroll, true, 'o parceiro do Duo novo rola (dia livre da missão do Duo)');

  // Controle: a própria rival2, em dia livre, ganha a rolagem.
  const as9 = { Authorization: `Bearer ${jwt.sign({ userId: 9 }, process.env.JWT_SECRET)}` };
  const own = await (await fetch(`${base}/api/communities/corrida/posts`, { headers: as9 })).json();
  assert.equal(own.continuous_scroll, true, 'o dia livre da própria missão libera');

  // ---- Participar por mérito (30/11): 7 dias cumpridos numa missão da área ----
  // Rival: 7 dias cumpridos pela rival2 (9) na missão dela não liberam o 8.
  const rivalMission = (await q(`SELECT id FROM missions WHERE user_id = 9 AND mode = 'rival'`)).rows[0].id;
  await q(`INSERT INTO checkins (mission_id, user_id, day_number, completed)
           SELECT $1, 9, d, true FROM generate_series(1, 21) d`, [rivalMission]);
  const rivalPost = await (await fetch(`${base}/api/communities/corrida/posts`, { method: 'POST', headers: as8, body: JSON.stringify({ content: 'uma dica' }) })).json();
  assert.equal(rivalPost.code, 'participation_locked', 'os dias do rival não contam');

  await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES
           (20,'p20','p20@exemplo.test','x',NOW()), (21,'p21','p21@exemplo.test','x',NOW()),
           (22,'p22','p22@exemplo.test','x',NOW()), (23,'p23','p23@exemplo.test','x',NOW()),
           (24,'p24','p24@exemplo.test','x',NOW())`);
  const areaMission = async (user, area, status, extra = {}) => (await q(
    `INSERT INTO missions (user_id, title, category, mode, status, area, duration_days, started_at, mission_weekdays)
     VALUES ($1, 't', 'c', 'solo', $2, $3, 30, COALESCE($4::timestamp, NOW() - INTERVAL '10 days'), $5::smallint[]) RETURNING id`,
    [user, status, area, extra.started_at || null, extra.weekdays || null])).rows[0].id;
  const days = (mission, user, list, { difficult = [], completed = true } = {}) => q(
    `INSERT INTO checkins (mission_id, user_id, day_number, completed, is_difficult)
     SELECT $1, $2, d, $4, d = ANY($5::int[]) FROM unnest($3::int[]) d`, [mission, user, list, completed, difficult]);
  const as = (id) => ({ Authorization: `Bearer ${jwt.sign({ userId: id }, process.env.JWT_SECRET)}`, 'Content-Type': 'application/json' });
  const join = async (id, slug = 'estudos') => {
    const r = await fetch(`${base}/api/communities/${slug}/join`, { method: 'POST', headers: as(id) });
    return { status: r.status, body: await r.json() };
  };

  // 20: missão de Mente ABANDONADA com 7 dias, 2 deles difíceis: entra e posta.
  const m20 = await areaMission(20, 'mente', 'abandoned');
  await days(m20, 20, [1, 2, 3, 4, 5, 6, 7], { difficult: [3, 5] });
  assert.equal((await join(20)).status, 200, 'dia difícil conta; missão abandonada vale');
  const p20 = await fetch(`${base}/api/communities/estudos/posts`, { method: 'POST', headers: as(20), body: JSON.stringify({ content: 'estudei hoje' }) });
  assert.equal(p20.status, 201);

  // 21: 6 dias cumpridos e o 7.º não cumprido: não entra; a página diz quanto falta.
  const m21 = await areaMission(21, 'mente', 'active');
  await days(m21, 21, [1, 2, 3, 4, 5, 6]);
  await days(m21, 21, [7], { completed: false });
  const j21 = await join(21);
  assert.equal(j21.status, 403);
  assert.equal(j21.body.code, 'participation_locked');
  assert.equal(j21.body.days_left, 1);
  assert.equal(j21.body.message, 'Para participar, cumpra 7 dias numa missão de Mente. Falta 1.');
  const page21 = await (await fetch(`${base}/api/communities/estudos`, { headers: as(21) })).json();
  assert.deepEqual(page21.participation, { allowed: false, days_done: 6, days_needed: 7, days_left: 1, area: 'mente', has_mission: true });
  assert.equal(page21.access.can_read_forum, true);
  assert.equal(page21.posts.length, 1, 'olhar continua livre');

  // 22: duas missões de Mente com 4 dias cada = 4 (por missão, sem somar).
  await days(await areaMission(22, 'mente', 'completed'), 22, [1, 2, 3, 4]);
  await days(await areaMission(22, 'mente', 'active'), 22, [1, 2, 3, 4]);
  assert.equal((await join(22)).body.days_done, 4);

  // 23: só de segunda a sexta, Dia 1 numa segunda: 7 check-ins, 5 valem
  // (sábado e domingo são dias livres; check-in antigo gravado direto).
  const m23 = await areaMission(23, 'mente', 'active', { started_at: '2026-11-02 12:00:00', weekdays: [1, 2, 3, 4, 5] });
  await days(m23, 23, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal((await join(23)).body.days_done, 5, 'dia livre não conta');

  // 24: 7 dias em Corpo não abrem Mente; abrem Corpo.
  await days(await areaMission(24, 'corpo', 'active'), 24, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal((await join(24)).body.days_done, 0, 'outra área não conta');
  assert.equal((await join(24, 'corrida')).status, 200);

  // Sem login: 401, nada gravado.
  const anon = await fetch(`${base}/api/communities/estudos/join`, { method: 'POST' });
  assert.equal(anon.status, 401);
  const members = (await q(`SELECT user_id FROM community_members cm JOIN communities c ON c.id = cm.community_id
                            WHERE c.slug = 'estudos' ORDER BY user_id`)).rows.map((r) => r.user_id);
  assert.deepEqual(members, [20]);

  // ---- Denúncia (01/12): quem não participa não esconde sozinho; vai para a fila ----
  const post20 = (await q(`SELECT cp.id FROM community_posts cp JOIN users u ON u.id = cp.user_id WHERE u.id = 20`)).rows[0].id;
  const reportAs = async (id, reason) => (await fetch(`${base}/api/communities/estudos/posts/${post20}/report`, {
    method: 'POST', headers: as(id), body: JSON.stringify({ reason })
  })).status;
  assert.equal(await reportAs(21, 'perigoso'), 201, 'quem tem 6 dias denuncia');
  assert.equal(await reportAs(22, 'spam'), 201);
  assert.equal(await reportAs(24, 'spam'), 201);
  let hidden = (await q('SELECT hidden_at FROM community_posts WHERE id = $1', [post20])).rows[0].hidden_at;
  assert.equal(hidden, null, '3 pessoas sem os 7 dias (uma com «perigoso») não escondem');
  const fila = await (await fetch(`${base}/api/communities/admin/hidden-posts`, { headers: as(1) })).json();
  assert.equal(fila.posts.length, 0);
  assert.deepEqual(fila.pending.map((p) => [p.id, p.priority, p.reports.length, p.hidden]), [[post20, 'alta', 3, false]]);
  assert.equal(JSON.stringify(fila).includes('reporter_id'), false);
  // 25 participa (7 dias em Mente): «perigoso» esconde na hora; só a dele marca o alerta.
  await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES (25,'p25','p25@exemplo.test','x',NOW())`);
  await days(await areaMission(25, 'mente', 'active'), 25, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(await reportAs(25, 'perigoso'), 201);
  hidden = (await q('SELECT hidden_at, hidden_reason FROM community_posts WHERE id = $1', [post20])).rows[0];
  assert.notEqual(hidden.hidden_at, null);
  assert.equal(hidden.hidden_reason, 'perigoso');
  const marked = (await q('SELECT reporter_id FROM community_post_reports WHERE post_id = $1 AND hid_post_at IS NOT NULL', [post20])).rows;
  assert.deepEqual(marked.map((r) => r.reporter_id), [25]);

  // ---- No máximo 3 missões ativas (01/12), com dois pedidos ao mesmo tempo ----
  await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES (26,'p26','p26@exemplo.test','x',NOW())`);
  await areaMission(26, 'mente', 'active');
  await areaMission(26, 'corpo', 'active');
  await areaMission(26, 'rotina', 'completed');
  // Duo de outra pessoa em que 26 é parceira: não conta.
  await q(`INSERT INTO missions (user_id, partner_id, title, category, mode, status) VALUES (25, 26, 't', 'c', 'parceiro', 'active')`);
  const create = () => fetch(`${base}/api/missions`, { method: 'POST', headers: as(26), body: JSON.stringify({ title: 'Nova', category: 'estudo' }) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
  const both = await Promise.all([create(), create()]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409], 'só um passa do limite');
  const refused = both.find((r) => r.status === 409).body;
  assert.equal(refused.code, 'mission_limit');
  assert.equal(refused.error, 'Você já tem 3 missões ativas. Termine ou abandone uma para abrir outra.');
  const active26 = (await q(`SELECT COUNT(*)::int AS n FROM missions WHERE user_id = 26 AND status = 'active'`)).rows[0].n;
  assert.equal(active26, 3);
});
