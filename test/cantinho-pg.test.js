// Cantinho (migração 031) no Postgres DE VERDADE, local e descartável: antes
// da 031, depois dela, papel nexus_app, corrida, exclusão da conta, cópia e
// restauração, e o SQL de volta que está no comentário da própria migração.
// Pulado sem CANTINHO_TEST_DATABASE_URL apontando para um banco LOCAL chamado
// nexus_cantinho_test (o teste APAGA o esquema dele).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.CANTINHO_TEST_DATABASE_URL || '';
const localTestDb = /nexus_cantinho_test/.test(dbUrl)
  && /localhost|127\.0\.0\.1|\/var\/run\/postgresql|host=\//.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const MIGRATION = path.join(repoRoot, 'migrations', '031_cantinho.sql');
const ROLE = path.join(repoRoot, 'scripts', 'sql', 'papel-do-app.sql');
const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
const psqlFile = (file) => run('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
  '-c', 'SET client_min_messages TO warning', '-f', file]);

test('Postgres: cantinho antes e depois da 031', {
  skip: localTestDb ? false : 'Defina CANTINHO_TEST_DATABASE_URL para um Postgres local descartável (nexus_cantinho_test).',
  timeout: 60000
}, async (t) => {
  const { Client } = require('pg');
  const admin = new Client({ connectionString: dbUrl });
  await admin.connect();
  t.after(async () => { try { await admin.end(); } catch (_) { /* nada */ } });
  const q = async (sql, p) => (await admin.query(sql, p)).rows;
  await q('DROP SCHEMA IF EXISTS public CASCADE');
  await q('CREATE SCHEMA public');
  for (const f of fs.readdirSync(path.join(repoRoot, 'migrations')).filter((n) => n.endsWith('.sql') && n < '031').sort()) {
    psqlFile(path.join(repoRoot, 'migrations', f));
  }
  psqlFile(ROLE);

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

  const senha = ['senha', 'de', 'teste', '1'].join('-');
  const hash = await require('bcryptjs').hash(senha, 4);
  for (const id of [1, 2, 3]) {
    await q('INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES ($1, $2, $3, $4, NOW())',
      [id, `falso${id}`, `falso${id}@exemplo.test`, hash]);
  }
  const dar = (uid, n) => q(`INSERT INTO coin_ledger (user_id, amount, reason, source_key)
    SELECT $1, 1, 'dia', 'dia:' || to_char(DATE '2026-01-01' + g, 'YYYY-MM-DD') FROM generate_series(1, $2::int) g`, [uid, n]);
  await dar(1, 60);
  await dar(2, 12);

  const app = express();
  app.use(express.json());
  app.use('/api/coins', require('../routes/coins'));
  app.use('/api/users', require('../routes/users'));
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  async function pedir(metodo, caminho, corpo, id = 1) {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${caminho}`, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId: id }, process.env.JWT_SECRET) },
      body: corpo && JSON.stringify(corpo)
    });
    return { status: r.status, body: await r.json() };
  }
  const comprar = (corpo, id) => pedir('POST', '/api/coins/buy', corpo, id);
  const usar = (corpo, id) => pedir('POST', '/api/coins/use', corpo, id);
  const saldo = async (id) => (await pedir('GET', '/api/coins', undefined, id)).body.balance;
  const linhas = () => q('SELECT * FROM coin_ledger ORDER BY id');

  // ---------- sem a 031 ----------
  let r = await pedir('GET', '/api/coins');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.items, []);
  assert.equal(r.body.shapes.length, 4);
  assert.equal((await comprar({ shape: 'bolinha' })).status, 200);
  assert.equal((await usar({ shape: 'bolinha' })).status, 200);
  for (const x of [await comprar({ item: 'caneca' }), await usar({ item: 'caneca' }), await comprar({ shape: 'costura' })]) {
    assert.equal(x.status, 503);
    assert.equal(x.body.code, 'items_unavailable');
  }

  // ---------- aplica (duas vezes): nenhuma linha muda ----------
  const antes = await linhas();
  psqlFile(MIGRATION);
  psqlFile(MIGRATION);
  // As permissões do nexus_app já valem antes de reaplicar o papel (nenhuma
  // tabela nova), e o script do papel continua passando depois.
  assert.equal((await comprar({ item: 'caneca' })).status, 200);
  psqlFile(ROLE);
  assert.deepEqual((await linhas()).slice(0, antes.length), antes);
  r = await pedir('GET', '/api/coins');
  assert.equal(r.body.in_use, 'bolinha');
  assert.deepEqual(r.body.items.map((i) => [i.key, i.owned, i.in_use]),
    [['caneca', true, false], ['vaso', false, false], ['gorro', false, false], ['cachecol', false, false]]);
  await assert.rejects(db.query('ALTER TABLE users DROP COLUMN cantinho_items'), { code: '42501' });

  // ---------- corrida: o mesmo item e dois itens com saldo para um ----------
  let par = await Promise.all([1, 2, 3, 4].map(() => comprar({ item: 'vaso' })));
  assert.deepEqual(par.map((x) => x.status).sort(), [200, 409, 409, 409]);
  assert.equal(await saldo(1), 60 - 7 - 4 - 8);
  await comprar({ item: 'caneca' }, 2); // sobra 8
  par = await Promise.all([comprar({ item: 'vaso' }, 2), comprar({ shape: 'bolinha' }, 2)]);
  assert.deepEqual(par.map((x) => x.status).sort(), [200, 409]);
  assert.ok(await saldo(2) >= 0);
  assert.equal((await comprar({ item: 'gorro' }, 2)).body.code, 'not_enough_coins');
  assert.equal((await usar({ item: 'gorro' }, 2)).body.code, 'not_owned');
  assert.equal((await comprar({ item: 'trono' })).status, 400);

  // ---------- pôr e tirar ----------
  assert.equal((await comprar({ item: 'gorro' })).status, 200);
  assert.equal((await comprar({ item: 'cachecol' })).status, 200);
  par = await Promise.all(['caneca', 'vaso', 'gorro', 'cachecol', 'caneca'].map((item) => usar({ item })));
  assert.deepEqual(par.map((x) => x.status), [200, 200, 200, 200, 200]);
  const cantinho = async (id) => (await q('SELECT cantinho_items FROM users WHERE id = $1', [id]))[0].cantinho_items;
  assert.deepEqual((await cantinho(1)).sort(), ['cachecol', 'caneca', 'gorro', 'vaso']);

  // 3.º no chão, 2.º na cabeça e 2.º no pescoço, ao mesmo tempo que outro tenta: peças só do teste.
  const { ITEM_BY_KEY } = require('../lib/coins');
  ITEM_BY_KEY.set('bone', { key: 'bone', price: 1, place: 'cabeca' });
  ITEM_BY_KEY.set('lenco', { key: 'lenco', price: 1, place: 'pescoco' });
  ITEM_BY_KEY.set('livros', { key: 'livros', price: 1, place: 'chao' });
  try {
    for (const item of ['bone', 'lenco', 'livros']) {
      assert.equal((await comprar({ item })).status, 200);
      assert.equal((await usar({ item })).body.code, 'place_full');
    }
    await usar({ item: 'gorro', on: false });
    par = await Promise.all([usar({ item: 'gorro' }), usar({ item: 'bone' })]);
    assert.deepEqual(par.map((x) => x.status).sort(), [200, 409]);
    await usar({ item: 'bone', on: false });
    assert.equal((await usar({ item: 'gorro' })).status, 200);
  } finally {
    ITEM_BY_KEY.delete('bone');
    ITEM_BY_KEY.delete('lenco');
    ITEM_BY_KEY.delete('livros');
    await q(`DELETE FROM coin_ledger WHERE source_key IN ('item:bone', 'item:lenco', 'item:livros')`);
  }
  assert.equal((await usar({ item: 'caneca', on: false, user_id: 1 }, 2)).status, 200);
  assert.equal((await cantinho(1)).length, 4); // a conta 2 não mexe na 1
  assert.equal(await saldo(1), 60 - 7 - 4 - 8 - 14 - 12);

  // ---------- costura e histórico ----------
  await dar(3, 9);
  assert.equal((await comprar({ shape: 'costura' }, 3)).body.balance, 0);
  assert.equal((await usar({ shape: 'costura' }, 3)).body.in_use, 'costura');
  r = await pedir('GET', '/api/coins/ledger');
  assert.deepEqual(r.body.entries.filter((e) => e.kind === 'item').map((e) => e.item), ['cachecol', 'gorro', 'vaso', 'caneca']);

  // ---------- o banco recusa o que está fora da regra ----------
  for (const [amount, reason, key] of [[1, 'item', 'item:trono'], [-4, 'item', 'item:Caneca'], [-4, 'item', 'forma:arco'],
    [-4, 'forma', 'forma:trono'], [-4, 'brinde', 'item:trono'], [2, 'dia', 'dia:2026-05-05']]) {
    await assert.rejects(q('INSERT INTO coin_ledger (user_id, amount, reason, source_key) VALUES (1, $1, $2, $3)', [amount, reason, key]),
      { code: '23514' }, key);
  }
  await assert.rejects(q(`UPDATE users SET cantinho_items = '{a,b,c,d,e,f,g,h,i}' WHERE id = 1`), { code: '23514' });

  // ---------- cópia e restauração (as mesmas opções de scripts/db-*.js) ----------
  const foto = async () => JSON.stringify([await linhas(), await q('SELECT id, trail_shape, cantinho_items FROM users ORDER BY id')]);
  const original = await foto();
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cantinho-'));
  t.after(() => fs.rmSync(pasta, { recursive: true, force: true }));
  const copia = path.join(pasta, 'copia.dump');
  run('pg_dump', ['--format=custom', '--no-owner', '--no-acl', '--file', copia, `--dbname=${dbUrl}`]);
  await q(`UPDATE users SET cantinho_items = NULL, trail_shape = NULL`);
  await q(`DELETE FROM coin_ledger`);
  run('pg_restore', ['--clean', '--if-exists', '--no-owner', '--no-acl', '--exit-on-error', `--dbname=${dbUrl}`, copia]);
  psqlFile(ROLE);
  assert.equal(await foto(), original);
  assert.equal((await usar({ item: 'vaso', on: false })).status, 200);
  assert.equal((await usar({ item: 'vaso' })).status, 200);

  // ---------- excluir a conta leva trocas e cantinho; a outra fica ----------
  const daOutra = await q('SELECT * FROM coin_ledger WHERE user_id = 1 ORDER BY id');
  r = await pedir('DELETE', '/api/users/me', { password: senha }, 2);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await q('SELECT 1 FROM coin_ledger WHERE user_id = 2')).length, 0);
  assert.equal((await q('SELECT 1 FROM users WHERE id = 2')).length, 0);
  assert.deepEqual(await q('SELECT * FROM coin_ledger WHERE user_id = 1 ORDER BY id'), daOutra);

  // ---------- o SQL de volta, lido do comentário da migração ----------
  const comentario = fs.readFileSync(MIGRATION, 'utf8').split('\n').filter((l) => l.startsWith('--   ')).map((l) => l.slice(5));
  const volta = comentario.slice(comentario.indexOf('BEGIN;'), comentario.indexOf('COMMIT;') + 1).join('\n');
  assert.match(volta, /DROP COLUMN IF EXISTS cantinho_items/);
  const arquivo = path.join(pasta, 'volta.sql');
  fs.writeFileSync(arquivo, volta);
  psqlFile(arquivo);
  r = await pedir('GET', '/api/coins');
  assert.equal(r.body.balance, 53); // as moedas dos itens voltaram
  assert.equal(r.body.in_use, 'bolinha');
  assert.deepEqual(r.body.items, []);
  assert.equal(await saldo(3), 9);
  assert.equal((await comprar({ item: 'caneca' })).status, 503);
  await assert.rejects(q(`UPDATE users SET trail_shape = 'costura' WHERE id = 1`), { code: '23514' });
  assert.equal((await q(`SELECT 1 FROM schema_migrations WHERE version = '031_cantinho'`)).length, 0);
  psqlFile(MIGRATION);
  assert.equal((await comprar({ item: 'caneca' })).status, 200);
});
