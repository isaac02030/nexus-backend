// Migração 020 (alinhar o banco de produção antigo). Leitura do SQL e, com
// um Postgres local descartável, a prova: no banco que imita a produção a
// comunidade volta a abrir; num banco novo, nada muda; com repetidos, para.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const FILE = path.join(root, 'migrations', '020_align_production.sql');
const sql = fs.readFileSync(FILE, 'utf8');
const code = sql.replace(/--[^\n]*/g, '');

describe('migração 020: leitura', () => {
  test('só acrescenta: sem DROP COLUMN, DROP TABLE, DELETE nem TRUNCATE', () => {
    assert.doesNotMatch(code, /DROP\s+(COLUMN|TABLE|INDEX)|\bDELETE\b|\bTRUNCATE\b/i);
    assert.match(code, /^\s*BEGIN;/m);
    assert.match(code, /COMMIT;\s*$/);
    assert.match(code, /'020_align_production'/);
  });

  test('copia joined_at para created_at só onde está vazio, e para com repetidos', () => {
    assert.match(code, /UPDATE community_members SET created_at = joined_at WHERE joined_at IS NOT NULL/);
    assert.match(code, /RAISE EXCEPTION 'Migração 020 parada/);
    for (const t of ['push_subscriptions', 'notification_log', 'community_mission_participants']) assert.match(code, new RegExp(`'${t}'`));
  });
});

const dbUrl = process.env.ALIGN_TEST_DATABASE_URL || '';
const adminOk = /\/postgres$/.test(dbUrl) && /localhost|127\.0\.0\.1/.test(dbUrl);

test('Postgres: banco que imita a produção alinha; banco novo não muda; repetidos param', {
  skip: adminOk ? false : 'Defina ALIGN_TEST_DATABASE_URL para o banco "postgres" de um Postgres LOCAL descartável (o teste cria e apaga bancos align_*).',
  timeout: 120000
}, async () => {
  const base = dbUrl.replace(/\/postgres$/, '');
  const psql = (db, args) => execFileSync('psql', [`${base}/${db}`, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q', '-At', ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  const fresh = (name) => {
    psql('postgres', ['-c', `DROP DATABASE IF EXISTS ${name}`]);
    psql('postgres', ['-c', `CREATE DATABASE ${name}`]);
  };
  const schema = (db) => psql(db, ['-c', `SELECT table_name||'|'||column_name||'|'||data_type||'|'||is_nullable||'|'||coalesce(column_default,'') FROM information_schema.columns WHERE table_schema='public' ORDER BY 1, ordinal_position`])
    + psql(db, ['-c', `SELECT indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY 1`]);

  // 1. Imitando a produção.
  fresh('align_prod');
  psql('align_prod', ['-f', path.join(__dirname, 'fixtures', 'producao-antiga-2026-11-30.sql')]);
  psql('align_prod', ['-c', `INSERT INTO community_members (community_id, user_id, joined_at) VALUES (1, 1, NOW() - INTERVAL '3 days'), (1, 2, NULL)`]);
  psql('align_prod', ['-f', FILE]);
  psql('align_prod', ['-f', FILE]); // de novo: seguro
  assert.equal(psql('align_prod', ['-c', `SELECT count(*) FROM community_members WHERE created_at IS NULL`]).trim(), '0');
  assert.equal(psql('align_prod', ['-c', `SELECT count(*) FROM community_members WHERE created_at = joined_at`]).trim(), '1');
  assert.equal(psql('align_prod', ['-c', `SELECT coalesce(column_default,'') FROM information_schema.columns WHERE table_name='communities' AND column_name='icon'`]).trim(), '');
  for (const t of ['push_subscriptions', 'notification_log', 'community_mission_participants']) {
    assert.ok(Number(psql('align_prod', ['-c', `SELECT count(*) FROM pg_indexes WHERE tablename='${t}' AND indexdef LIKE 'CREATE UNIQUE%' AND indexname NOT LIKE '%pkey'`])) >= 1, t);
  }
  assert.equal(psql('align_prod', ['-c', `SELECT count(*) FROM schema_migrations WHERE version = '020_align_production'`]).trim(), '1');

  // 2. Banco novo, feito pelas migrações: a 020 não muda o esquema.
  fresh('align_novo');
  for (const f of fs.readdirSync(path.join(root, 'migrations')).filter((n) => /^\d{3}_.*\.sql$/.test(n) && !n.startsWith('020')).sort()) {
    psql('align_novo', ['-c', 'SET client_min_messages TO warning', '-f', path.join(root, 'migrations', f)]);
  }
  const before = schema('align_novo');
  psql('align_novo', ['-f', FILE]);
  assert.equal(schema('align_novo'), before);

  // 3. Repetidos: para com mensagem clara e não muda nada.
  fresh('align_dup');
  psql('align_dup', ['-f', path.join(__dirname, 'fixtures', 'producao-antiga-2026-11-30.sql')]);
  psql('align_dup', ['-c', `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (1,'https://fcm.googleapis.com/x','k','a'),(1,'https://fcm.googleapis.com/x','k','a')`]);
  assert.throws(() => psql('align_dup', ['-f', FILE]), /Migração 020 parada: push_subscriptions/);
  assert.equal(psql('align_dup', ['-c', `SELECT count(*) FROM information_schema.columns WHERE table_name='community_members' AND column_name='created_at'`]).trim(), '0');

  for (const name of ['align_prod', 'align_novo', 'align_dup']) psql('postgres', ['-c', `DROP DATABASE IF EXISTS ${name}`]);
});
