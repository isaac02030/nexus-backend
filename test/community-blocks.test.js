// Bloquear pessoa na Comunidade (PR 0, 22/12). Banco simulado (nunca banco
// real). Reaproveita user_blocks (011). Casos negados: sem login, o próprio
// conteúdo, conteúdo que não existe ou escondido, par ativo (Duo/Rival não
// muda), sem a tabela; e o bloqueio vale nos dois sentidos em lista,
// destaques, post por link, comentários, apoiar e comentar.
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');

const communitiesRouter = require('../routes/communities');
const { resetForTests } = require('../lib/community-blocks');

const app = express();
app.use(express.json());
app.use('/api/communities', communitiesRouter);

const normalize = (sql) => String(sql).replace(/\s+/g, ' ').trim();

const db = {};
function resetDb() {
  db.community = { id: 3, slug: 'foco', name: 'Foco', category: 'estudo', area: 'mente', member_count: 3 };
  // Post 10 da pessoa 2; post 11 da pessoa 3; post 12 da pessoa 1 (quem pede).
  db.posts = [
    { id: 10, community_id: 3, user_id: 2, content: 'post da pessoa 2' },
    { id: 11, community_id: 3, user_id: 3, content: 'post da pessoa 3' },
    { id: 12, community_id: 3, user_id: 1, content: 'post meu' },
    { id: 13, community_id: 3, user_id: 4, content: 'post escondido', hidden_at: '2026-12-20' }
  ];
  // No post 11 (da pessoa 3): comentário 50 da pessoa 2 e 51 da pessoa 3.
  db.comments = [
    { id: 50, post_id: 11, user_id: 2, content: 'comentário da pessoa 2' },
    { id: 51, post_id: 11, user_id: 3, content: 'comentário da pessoa 3' }
  ];
  db.supports = [{ post_id: 10, user_id: 3, created_at: new Date() }];
  db.blocks = [];
  // Duo na mesma missão: { user_id, partner_id, status }.
  db.duoMissions = [];
  // Par por mission_matches: { status, a: { user_id, status }, b: { user_id, status } }.
  db.matches = [];
  db.ready = true;
  db.regclassError = null;
  db.failInsert = null;
  db.queries = [];
  resetForTests();
}

const blocked = (a, b) => db.blocks.some((x) => (x.blocker_id === a && x.blocked_id === b) || (x.blocker_id === b && x.blocked_id === a));
// Filtro de bloqueio do SQL: quem vê é sempre $2 nas consultas de lista.
function applyBlockFilter(text, params, rows, authorKey = 'user_id') {
  if (!/FROM user_blocks ub/.test(text)) return rows;
  const viewer = Number(params[1]);
  return rows.filter((r) => !blocked(viewer, Number(r[authorKey])));
}

function handle(sql, params = []) {
  const text = normalize(sql);
  db.queries.push({ text, params });
  if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text)) return { rows: [] };
  if (/adult_confirmed/.test(text)) return { rows: [{ adult_confirmed: true }] };
  if (/to_regclass\('public\.user_blocks'\)/.test(text)) {
    if (db.regclassError) throw Object.assign(new Error('conexão caiu'), { code: db.regclassError });
    return { rows: [{ ready: db.ready }] };
  }

  // Bloqueio entre duas pessoas.
  if (/^SELECT 1 FROM user_blocks WHERE \(blocker_id = \$1 AND blocked_id = \$2\)/.test(text)) {
    return { rows: blocked(Number(params[0]), Number(params[1])) ? [{ '?column?': 1 }] : [] };
  }
  if (/^INSERT INTO user_blocks/.test(text)) {
    if (db.failInsert) throw Object.assign(new Error('sem tabela'), { code: db.failInsert });
    const [a, b] = params.map(Number);
    if (!db.blocks.some((x) => x.blocker_id === a && x.blocked_id === b)) db.blocks.push({ id: db.blocks.length + 1, blocker_id: a, blocked_id: b });
    return { rows: [], rowCount: 1 };
  }
  // Par ativo (lib/community-blocks.js, activePairBetween).
  // O simulador segue o SQL: o filtro de status das duas missões do par só
  // vale se estiver na consulta (sem a correção, o par concluído contaria).
  if (/^SELECT 1 FROM missions m WHERE m\.status = 'active'/.test(text) && /mission_matches/.test(text)) {
    const [a, b] = params.map(Number);
    const same = (x, y) => (x === a && y === b) || (x === b && y === a);
    const duo = db.duoMissions.some((m) => m.status === 'active' && same(m.user_id, m.partner_id));
    const exigeAtivas = /ma\.status = 'active' AND mb\.status = 'active'/.test(text);
    const par = db.matches.some((mm) => mm.status === 'active'
      && (!exigeAtivas || (mm.a.status === 'active' && mm.b.status === 'active'))
      && same(mm.a.user_id, mm.b.user_id));
    return { rows: duo || par ? [{ '?column?': 1 }] : [] };
  }

  // Autor do post / comentário para bloquear.
  if (/^SELECT cp\.user_id FROM community_posts cp JOIN communities c/.test(text)) {
    const p = db.posts.find((x) => x.id === Number(params[0]) && params[1] === db.community.slug);
    if (!p || (p.hidden_at && p.user_id !== Number(params[2]))) return { rows: [] };
    return { rows: [{ user_id: p.user_id }] };
  }
  if (/^SELECT cc\.user_id FROM community_comments cc JOIN community_posts cp/.test(text)) {
    const c = db.comments.find((x) => x.id === Number(params[0]) && x.post_id === Number(params[1]) && params[2] === db.community.slug);
    if (!c || (c.hidden_at && c.user_id !== Number(params[3]))) return { rows: [] };
    return { rows: [{ user_id: c.user_id }] };
  }

  // Comunidade.
  if (/^SELECT c\.\*, CASE WHEN cm\.user_id IS NOT NULL/.test(text)) {
    return { rows: params[1] === db.community.slug ? [{ ...db.community, is_member: true, missions_done: 0, total_days: 0 }] : [] };
  }
  if (/FROM communities WHERE slug = \$1/.test(text)) {
    return { rows: params[0] === db.community.slug ? [{ ...db.community }] : [] };
  }

  // Destaques (tem JOIN nos apoios da semana).
  if (/FROM community_posts cp JOIN users u ON cp\.user_id = u\.id JOIN community_post_supports s/.test(text)) {
    const rows = db.posts.filter((p) => !p.hidden_at && db.supports.some((s) => s.post_id === p.id))
      .map((p) => ({ ...p, username: `pessoa${p.user_id}`, week_supports: 1, supports: 1, supported_by_me: false, author_missions: 0 }));
    return { rows: applyBlockFilter(text, params, rows) };
  }
  // Lista de posts (GET /:slug e feed).
  if (/FROM community_posts cp JOIN users u ON cp\.user_id = u\.id WHERE cp\.community_id = \$1/.test(text)) {
    const viewer = Number(params[1]);
    const rows = db.posts.filter((p) => !p.hidden_at || p.user_id === viewer)
      .map((p) => ({ ...p, username: `pessoa${p.user_id}`, hidden: !!p.hidden_at, created_at: new Date(), cursor_time: '2026-12-22 10:00:00', supports: 0, supported_by_me: false, author_missions: 0 }));
    return { rows: applyBlockFilter(text, params, rows) };
  }
  // Post alvo (comentários e apoio).
  if (/^SELECT cp\.id, cp\.user_id, \(to_jsonb\(cp\) ->> 'hidden_at'\) IS NOT NULL AS hidden FROM community_posts cp WHERE cp\.id = \$1 AND cp\.community_id = \$2$/.test(text)) {
    const p = db.posts.find((x) => x.id === Number(params[0]));
    return { rows: p ? [{ id: p.id, user_id: p.user_id, hidden: !!p.hidden_at }] : [] };
  }
  // Lista de comentários.
  if (/FROM community_comments cc JOIN users u ON cc\.user_id = u\.id/.test(text)) {
    const rows = db.comments.filter((c) => c.post_id === Number(params[0]))
      .map((c) => ({ ...c, username: `pessoa${c.user_id}`, hidden: false, created_at: new Date(), supports: 0, supported_by_me: false }));
    return { rows: applyBlockFilter(text, params, rows) };
  }
  // Comentário alvo do apoio.
  if (/^SELECT cc\.id, cc\.user_id, cp\.user_id AS post_author_id/.test(text)) {
    const c = db.comments.find((x) => x.id === Number(params[0]) && x.post_id === Number(params[1]));
    if (!c) return { rows: [] };
    const p = db.posts.find((x) => x.id === c.post_id);
    return { rows: [{ id: c.id, user_id: c.user_id, post_author_id: p.user_id, hidden: false }] };
  }
  if (/^INSERT INTO community_(post|comment)_supports/.test(text)) return { rows: [{ id: 1 }], rowCount: 1 };
  if (/^INSERT INTO community_comments/.test(text)) return { rows: [{ id: 99, post_id: params[0], user_id: params[1], content: params[2] }] };
  return { rows: [] };
}

let server;
let baseUrl;
const logged = [];
const tokenFor = (id) => jwt.sign({ userId: id }, process.env.JWT_SECRET);

async function call(method, path, { user = 1, body } = {}) {
  const r = await fetch(`${baseUrl}/api/communities${path}`, {
    method,
    headers: { ...(user ? { Authorization: `Bearer ${tokenFor(user)}` } : {}), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const raw = await r.text();
  return { status: r.status, raw, body: raw ? JSON.parse(raw) : {} };
}

const postIds = (list) => list.map((p) => Number(p.id)).sort((a, b) => a - b);
const writes = () => db.queries.filter((q) => /^(INSERT|UPDATE|DELETE)/i.test(q.text));

describe('Comunidade: bloquear pessoa', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    for (const m of ['log', 'info', 'warn', 'error']) mock.method(console, m, (...a) => logged.push(a.map(String).join(' ')));
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    resetDb();
    logged.length = 0;
  });

  // ---------- As rotas de bloquear ----------
  test('bloquear pelo post: grava [quem pede, autor], resposta neutra sem user_id', async () => {
    const r = await call('POST', '/foco/posts/10/block');
    assert.equal(r.status, 200);
    assert.equal(r.body.blocked, true);
    assert.equal(r.body.message, 'Pronto. Vocês deixam de ver os posts e comentários um do outro. Para desfazer, vá em Ajustes, Pessoas bloqueadas.');
    assert.match(r.body.message, /Ajustes/);
    assert.deepEqual(db.blocks.map((b) => [b.blocker_id, b.blocked_id]), [[1, 2]]);
    assert.doesNotMatch(r.raw, /user_id|"2"|pessoa2/);
    assert.deepEqual(logged, []);
  });

  test('bloquear pelo comentário: acha o autor do comentário (não o do post)', async () => {
    const r = await call('POST', '/foco/posts/11/comments/50/block');
    assert.equal(r.status, 200);
    assert.deepEqual(db.blocks.map((b) => [b.blocker_id, b.blocked_id]), [[1, 2]]);
  });

  test('de novo: mesma resposta neutra, sem linha duplicada', async () => {
    await call('POST', '/foco/posts/10/block');
    const r = await call('POST', '/foco/posts/10/block');
    assert.equal(r.status, 200);
    assert.equal(db.blocks.length, 1);
  });

  test('negado: sem login, 401 e nada gravado', async () => {
    assert.equal((await call('POST', '/foco/posts/10/block', { user: null })).status, 401);
    assert.equal((await call('POST', '/foco/posts/11/comments/50/block', { user: null })).status, 401);
    assert.equal(db.blocks.length, 0);
  });

  test('negado: o próprio post ou comentário, 400 own_content', async () => {
    const r = await call('POST', '/foco/posts/12/block');
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'own_content');
    assert.equal((await call('POST', '/foco/posts/11/comments/51/block', { user: 3 })).body.code, 'own_content');
    assert.equal(db.blocks.length, 0);
  });

  test('negado: post/comentário que não existe, de outra comunidade, id inválido ou escondido de outra pessoa: 404', async () => {
    for (const path of ['/foco/posts/999/block', '/outra/posts/10/block', '/foco/posts/abc/block', '/foco/posts/0/block',
      '/foco/posts/13/block', '/foco/posts/11/comments/999/block', '/foco/posts/10/comments/50/block']) {
      const r = await call('POST', path);
      assert.equal(r.status, 404, path);
    }
    assert.equal(db.blocks.length, 0);
  });

  test('negado: Duo/Rival ativo entre os dois: 409 active_pair, nada gravado, missão e par intactos', async () => {
    db.matches = [{ status: 'active', a: { user_id: 1, status: 'active' }, b: { user_id: 2, status: 'active' } }];
    const r = await call('POST', '/foco/posts/10/block');
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'active_pair');
    assert.equal(r.body.error, 'Vocês estão numa missão juntos. Para bloquear, use “Bloquear” no chat da missão: isso encerra a dupla e o outro lado fica sabendo que acabou.');
    assert.match(r.body.error, /chat da missão/);
    assert.equal(db.blocks.length, 0);
    assert.deepEqual(writes(), []);
  });

  test('negado: Duo na mesma missão ativa: 409 active_pair', async () => {
    db.duoMissions = [{ user_id: 2, partner_id: 1, status: 'active' }];
    const r = await call('POST', '/foco/posts/10/block');
    assert.equal(r.status, 409);
    assert.equal(db.blocks.length, 0);
  });

  for (const [caso, a, b] of [
    ['minha missão concluída', 'completed', 'active'],
    ['missão do outro abandonada', 'active', 'abandoned'],
    ['as duas concluídas', 'completed', 'completed']
  ]) {
    test(`par por mission_matches com ${caso}: deixa bloquear (o chat já não aparece no site)`, async () => {
      db.matches = [{ status: 'active', a: { user_id: 1, status: a }, b: { user_id: 2, status: b } }];
      const r = await call('POST', '/foco/posts/10/block');
      assert.equal(r.status, 200);
      assert.deepEqual(db.blocks.map((x) => [x.blocker_id, x.blocked_id]), [[1, 2]]);
    });
  }

  test('Duo na mesma missão já concluída: deixa bloquear', async () => {
    db.duoMissions = [{ user_id: 2, partner_id: 1, status: 'completed' }];
    assert.equal((await call('POST', '/foco/posts/10/block')).status, 200);
  });

  test('negado (falha fechada): erro de banco ao conferir a tabela dá 500, nunca lista sem filtro', async () => {
    db.blocks = [{ id: 1, blocker_id: 1, blocked_id: 2 }];
    db.regclassError = '57P01';
    const pagina = await call('GET', '/foco');
    assert.equal(pagina.status, 500);
    assert.equal(pagina.raw.includes('post da pessoa 2'), false);
    const feed = await call('GET', '/foco/posts');
    assert.equal(feed.status, 500);
    assert.equal(feed.raw.includes('post da pessoa 2'), false);
    assert.equal((await call('GET', '/foco/highlights')).status, 500);
    assert.equal((await call('GET', '/foco/posts/10/comments')).status, 500);
    assert.equal((await call('POST', '/foco/posts/10/support')).status, 500);
    assert.equal((await call('POST', '/foco/posts/10/comments', { body: { content: 'oi' } })).status, 500);
    assert.ok(!db.queries.some((q) => /^INSERT INTO community_(post|comment)_supports|^INSERT INTO community_comments/.test(q.text)), 'nada gravado');
    assert.equal(logged.some((l) => l.includes('post da pessoa')), false);
  });

  test('bloquear nunca mexe em missões nem pares (só grava em user_blocks)', async () => {
    await call('POST', '/foco/posts/10/block');
    for (const q of writes()) assert.match(q.text, /^INSERT INTO user_blocks/);
  });

  test('negado: sem a tabela (antes da 011): 503 calmo, sem log', async () => {
    db.failInsert = '42P01';
    const r = await call('POST', '/foco/posts/10/block');
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'unavailable');
    assert.deepEqual(logged, []);
  });

  // ---------- O que muda depois do bloqueio (nos dois sentidos) ----------
  for (const [quem, bloqueio] of [['quem bloqueou', { blocker_id: 1, blocked_id: 2 }], ['quem foi bloqueado', { blocker_id: 2, blocked_id: 1 }]]) {
    test(`lista da comunidade e feed: ${quem} não vê os posts do outro`, async () => {
      db.blocks = [{ id: 1, ...bloqueio }];
      const pagina = await call('GET', '/foco');
      assert.deepEqual(postIds(pagina.body.posts), [11, 12]);
      const feed = await call('GET', '/foco/posts');
      assert.deepEqual(postIds(feed.body.posts), [11, 12]);
    });

    test(`destaques: ${quem} não vê o post do outro`, async () => {
      db.blocks = [{ id: 1, ...bloqueio }];
      const r = await call('GET', '/foco/highlights');
      assert.deepEqual(postIds(r.body.highlights), []);
    });

    test(`post por link (comentários) e comentar: ${quem} recebe 404`, async () => {
      db.blocks = [{ id: 1, ...bloqueio }];
      assert.equal((await call('GET', '/foco/posts/10/comments')).status, 404);
      assert.equal((await call('POST', '/foco/posts/10/comments', { body: { content: 'oi' } })).status, 404);
      assert.ok(!db.queries.some((q) => /^INSERT INTO community_comments/.test(q.text)));
    });

    test(`comentários de outro post: ${quem} não vê os do outro`, async () => {
      db.blocks = [{ id: 1, ...bloqueio }];
      const r = await call('GET', '/foco/posts/11/comments');
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.comments.map((c) => Number(c.id)), [51]);
    });

    test(`apoiar post e comentário do outro: ${quem} recebe 404, nada gravado`, async () => {
      db.blocks = [{ id: 1, ...bloqueio }];
      assert.equal((await call('POST', '/foco/posts/10/support')).status, 404);
      assert.equal((await call('POST', '/foco/posts/11/comments/50/support')).status, 404);
      assert.ok(!db.queries.some((q) => /^INSERT INTO community_(post|comment)_supports/.test(q.text)));
    });
  }

  test('controle: sem bloqueio, tudo aparece', async () => {
    assert.deepEqual(postIds((await call('GET', '/foco')).body.posts), [10, 11, 12]);
    assert.deepEqual(postIds((await call('GET', '/foco/highlights')).body.highlights), [10]);
    assert.equal((await call('GET', '/foco/posts/10/comments')).status, 200);
    assert.deepEqual((await call('GET', '/foco/posts/11/comments')).body.comments.map((c) => Number(c.id)), [50, 51]);
  });

  test('o bloqueio entre 1 e 2 não esconde nada para uma terceira pessoa', async () => {
    db.blocks = [{ id: 1, blocker_id: 1, blocked_id: 2 }];
    // (o 13 é o post escondido da própria pessoa 4, que ela continua vendo)
    assert.deepEqual(postIds((await call('GET', '/foco', { user: 4 })).body.posts), [10, 11, 12, 13]);
  });

  test('desbloquear (apagar a linha, como faz DELETE /api/users/me/blocks/:id): volta a aparecer', async () => {
    await call('POST', '/foco/posts/10/block');
    assert.deepEqual(postIds((await call('GET', '/foco')).body.posts), [11, 12]);
    db.blocks = [];
    assert.deepEqual(postIds((await call('GET', '/foco')).body.posts), [10, 11, 12]);
  });

  test('antes da 011 (sem a tabela): listas seguem como antes, sem erro', async () => {
    db.ready = false;
    const r = await call('GET', '/foco');
    assert.equal(r.status, 200);
    assert.deepEqual(postIds(r.body.posts), [10, 11, 12]);
    assert.ok(!db.queries.some((q) => /FROM user_blocks ub/.test(q.text)));
  });

  test('nenhuma resposta de lista leva user_id', async () => {
    for (const path of ['/foco', '/foco/posts', '/foco/highlights', '/foco/posts/11/comments']) {
      const r = await call('GET', path);
      assert.doesNotMatch(r.raw, /"user_id"/, path);
    }
  });
});
