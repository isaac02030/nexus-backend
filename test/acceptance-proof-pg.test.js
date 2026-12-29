// Prova do aceite na exclusão da conta (037) no Postgres real: o que fica, o
// que não fica, senha errada, sem chave, com erro, os papéis de verdade
// (nexus_app e nexus_backup), o script de conferência, e o servidor sem a 037.
// Pulado sem ACCEPTANCE_PROOF_TEST_DATABASE_URL apontando para um banco LOCAL e
// descartável (nexus_acceptance_proof_test; o esquema é recriado).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawnSync } = require('node:child_process');

const dbUrl = process.env.ACCEPTANCE_PROOF_TEST_DATABASE_URL || '';
const localTestDb = /\/nexus_acceptance_proof_test$/.test(dbUrl) && /@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const psqlFile = (...file) => execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
  '-c', 'SET client_min_messages TO warning', '-f', path.join(repoRoot, ...file)], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
const MIGRATION = ['migrations', '037_acceptance_proofs.sql'];
const APP_ROLE = ['scripts', 'sql', 'papel-do-app.sql'];
const SENHA = 'senha-de-teste';

test('Postgres: prova do aceite na exclusão da conta', {
  skip: localTestDb ? false : 'Defina ACCEPTANCE_PROOF_TEST_DATABASE_URL para um Postgres local descartável (nexus_acceptance_proof_test).',
  timeout: 120000
}, async (t) => {
  const { Client } = require('pg');
  const connect = async (role) => {
    const url = new URL(dbUrl);
    if (role) { url.username = role; url.password = ''; }
    const client = new Client({ connectionString: url.toString() });
    await client.connect();
    t.after(async () => { try { await client.end(); } catch (_) { /* nada */ } });
    return client;
  };
  const admin = await connect();
  const q = async (sql, p) => (await admin.query(sql, p)).rows;
  await q('DROP SCHEMA IF EXISTS public CASCADE');
  await q('CREATE SCHEMA public');
  const files = fs.readdirSync(path.join(repoRoot, 'migrations')).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort();
  for (const f of files.filter((f) => f < '037')) psqlFile('migrations', f);
  psqlFile(...APP_ROLE);
  psqlFile('scripts', 'sql', 'papel-do-backup.sql');

  const appUrl = new URL(dbUrl);
  appUrl.username = 'nexus_app';
  appUrl.password = '';
  Object.assign(process.env, { DATABASE_URL: appUrl.toString(), DATABASE_SSL: 'disable', JWT_SECRET: 'teste-apenas-local', NODE_ENV: 'test' });
  const jwt = require('jsonwebtoken');
  const bcrypt = require('bcryptjs');
  const app = require('../server');
  const { db } = require('../lib/db');
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });

  const KEY = crypto.randomBytes(32).toString('hex');
  const OLD_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ACCEPTANCE_PROOF_KEY = KEY;
  const hash = await bcrypt.hash(SENHA, 4);
  const ACEITE = '2026-12-11T10:20:30.123Z';
  let next = 6050;
  const user = async ({ email, terms = 'beta-4', adult = true } = {}) => {
    const id = (next += 1);
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at, terms_version, terms_accepted_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, `apelido${id}`, email || `Falso${id}@Exemplo.test`, hash, adult ? new Date() : null, terms, terms ? ACEITE : null]);
    return id;
  };
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const logged = [];
  t.mock.method(console, 'error', (...args) => { logged.push(args.map(String).join(' ')); });
  const leave = async (id, password = SENHA) => {
    logged.length = 0;
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/users/me`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt.sign({ userId: id, pv: 0 }, process.env.JWT_SECRET)}` },
      body: JSON.stringify({ password })
    });
    return { status: r.status, body: await r.json(), left: (await q('SELECT 1 FROM users WHERE id = $1', [id])).length };
  };
  const GONE = { status: 200, body: { deleted: true }, left: 0 };
  const proofs = () => q('SELECT * FROM acceptance_proofs ORDER BY apagar_em');
  const denied = (client, sql, code = '42501') => assert.rejects(client.query(sql), { code }, sql);

  // ---------- Servidor novo, banco SEM a 037 ----------
  assert.deepEqual(await leave(await user()), GONE);
  assert.deepEqual(logged, ['Acceptance proof error: 42P01']);

  // ---------- A migração duas vezes: o papel já nasce no mínimo, e continua ao reaplicar ----------
  psqlFile('scripts', 'sql', '037-antes.sql');
  psqlFile(...MIGRATION);
  psqlFile(...MIGRATION);
  const asApp = await connect('nexus_app');
  const asBackup = await connect('nexus_backup');
  const least = async () => {
    const columns = (await q(`SELECT column_name c FROM information_schema.columns WHERE table_name = 'acceptance_proofs'`)).map((r) => r.c);
    assert.deepEqual(columns.sort(), ['age_statement', 'apagar_em', 'email_code', 'key_fingerprint', 'terms_accepted_at', 'terms_version']);
    for (const c of columns.filter((c) => c !== 'apagar_em')) {
      await denied(asApp, `SELECT ${c} FROM acceptance_proofs`);
      await denied(asApp, `DELETE FROM acceptance_proofs WHERE ${c} IS NOT NULL`);
    }
    for (const sql of ['SELECT * FROM acceptance_proofs', 'UPDATE acceptance_proofs SET apagar_em = NOW()', 'TRUNCATE acceptance_proofs', 'DROP TABLE acceptance_proofs',
      `INSERT INTO acceptance_proofs (email_code, key_fingerprint, terms_version, terms_accepted_at) VALUES (repeat('a', 64), repeat('a', 12), 'x', NOW()) RETURNING email_code`]) await denied(asApp, sql);
    await asApp.query('SELECT apagar_em FROM acceptance_proofs');
    await asBackup.query('SELECT * FROM acceptance_proofs');
    for (const sql of ['DELETE FROM acceptance_proofs', 'UPDATE acceptance_proofs SET apagar_em = NOW()']) await denied(asBackup, sql);
  };
  await least();
  for (let i = 0; i < 2; i += 1) { psqlFile(...APP_ROLE); psqlFile('scripts', 'sql', 'papel-do-backup.sql'); await least(); }
  assert.match(psqlFile('scripts', 'sql', '037-depois.sql'), /nexus_app *\| t *\| t *\| f *\| f *\| t *\| f/);
  assert.match(psqlFile('scripts', 'sql', '037-depois.sql'), /ok: o app não lê as provas\./);
  // Uma cópia velha do papel (sem o passo 7), ou uma coluna só: a conferência acusa.
  for (const solta of ['SELECT, INSERT, UPDATE, DELETE', 'SELECT (terms_version)']) {
    await q(`GRANT ${solta} ON acceptance_proofs TO nexus_app`);
    assert.match(psqlFile('scripts', 'sql', '037-depois.sql'), /ERRO: o app consegue ler as provas/);
    psqlFile(...APP_ROLE);
    assert.match(psqlFile('scripts', 'sql', '037-depois.sql'), /ok: o app não lê as provas\./);
  }
  // O resto do app continua com o que tinha.
  assert.equal((await q(`SELECT has_table_privilege('nexus_app', 'users', 'SELECT, UPDATE') ok`))[0].ok, true);

  // ---------- Negado: senha errada, sem senha ou sem login não grava ----------
  const fica = await user();
  for (const [password, status] of [['errada', 403], ['', 400], [null, 400]]) assert.equal((await leave(fica, password)).status, status);
  assert.deepEqual([await proofs(), (await q('SELECT 1 FROM users WHERE id = $1', [fica])).length], [[], 1]);

  // ---------- O que fica ----------
  const before = Date.now();
  const id = await user({ email: '  Pessoa.Teste@Exemplo.TEST ' });
  assert.deepEqual(await leave(id), GONE);
  assert.deepEqual(logged, []);
  const [proof, ...more] = await proofs();
  assert.equal(more.length, 0);
  const code = crypto.createHmac('sha256', KEY).update('pessoa.teste@exemplo.test').digest('hex');
  assert.deepEqual([proof.email_code, proof.terms_version, proof.terms_accepted_at.toISOString(), proof.age_statement], [code, 'beta-4', ACEITE, '18+ autodeclarado']);
  assert.match(proof.key_fingerprint, /^[0-9a-f]{12}$/);
  assert.ok(!KEY.includes(proof.key_fingerprint));
  const five = new Date(before); five.setUTCFullYear(five.getUTCFullYear() + 5);
  assert.ok(Math.abs(proof.apagar_em - five) < 36 * 3600e3, 'cinco anos');
  assert.doesNotMatch(JSON.stringify(proof), new RegExp(`pessoa|exemplo|apelido|${id}`, 'i'));

  // Sem aceite registrado: nada inventado. Sem 18+ registrado: o campo fica vazio.
  await q('DELETE FROM acceptance_proofs');
  assert.deepEqual(await leave(await user({ terms: null })), GONE);
  assert.deepEqual([await proofs(), logged], [[], []]);
  assert.deepEqual(await leave(await user({ adult: false })), GONE);
  assert.deepEqual((await proofs()).map((p) => p.age_statement), [null]);
  await q('DELETE FROM acceptance_proofs');

  // ---------- Sem chave, chave fraca ou erro: a conta sai, e o log leva só o código ----------
  const jwtSecret = process.env.JWT_SECRET;
  for (const key of [undefined, '', 'curta', 'a'.repeat(64), KEY]) {
    // A última é forte, mas igual ao JWT_SECRET: vale como ausente.
    if (key === KEY) process.env.JWT_SECRET = KEY;
    if (key === undefined) delete process.env.ACCEPTANCE_PROOF_KEY; else process.env.ACCEPTANCE_PROOF_KEY = key;
    assert.deepEqual(await leave(await user()), GONE);
    assert.deepEqual([await proofs(), logged], [[], ['Acceptance proof error: proof_key_missing']]);
  }
  process.env.JWT_SECRET = jwtSecret;
  process.env.ACCEPTANCE_PROOF_KEY = KEY;
  await q('REVOKE INSERT ON acceptance_proofs FROM nexus_app');
  assert.deepEqual(await leave(await user()), GONE);
  assert.deepEqual(logged, ['Acceptance proof error: 42501']);
  psqlFile(...APP_ROLE);
  await q('ALTER TABLE acceptance_proofs ADD CONSTRAINT quebra CHECK (false)');
  assert.deepEqual(await leave(await user()), GONE);
  assert.deepEqual([await proofs(), logged], [[], ['Acceptance proof error: 23514']]);
  await q('ALTER TABLE acceptance_proofs DROP CONSTRAINT quebra');

  // A exclusão falhou no fim: a prova volta atrás junto.
  await q('CREATE FUNCTION nao() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION \'não\'; END $f$');
  await q('CREATE TRIGGER nao BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION nao()');
  const preso = await leave(await user());
  assert.deepEqual([preso.status, preso.left, await proofs()], [500, 1, []]);
  await q('DROP TRIGGER nao ON users');

  // Dois pedidos ao mesmo tempo: uma prova só.
  const dupla = await user();
  const both = await Promise.all([leave(dupla), leave(dupla)]);
  assert.equal(both.filter((r) => r.status === 200).length, 1);
  assert.equal((await proofs()).length, 1);
  await q('DELETE FROM acceptance_proofs');

  // ---------- O app apaga só as vencidas ----------
  assert.deepEqual(await leave(await user()), GONE);
  await q(`INSERT INTO acceptance_proofs (email_code, key_fingerprint, terms_version, terms_accepted_at, apagar_em)
    VALUES (repeat('a', 64), repeat('a', 12), 'beta-1', NOW(), NOW() - INTERVAL '1 day')`);
  // No prazo, o banco recusa, sozinha ou junto com uma vencida: nada sai.
  for (const where of ['', ' WHERE apagar_em > NOW()']) await denied(asApp, `DELETE FROM acceptance_proofs${where}`);
  assert.equal((await proofs()).length, 2);
  assert.equal((await asApp.query('DELETE FROM acceptance_proofs WHERE apagar_em <= NOW()')).rowCount, 1);
  assert.deepEqual((await proofs()).map((p) => p.terms_version), ['beta-4']);
  await q('DELETE FROM acceptance_proofs');

  // ---------- pg_dump com o papel do backup leva a prova; restaurada, o gatilho volta ----------
  await leave(await user());
  const backupUrl = new URL(dbUrl);
  backupUrl.username = 'nexus_backup';
  backupUrl.password = '';
  const dump = execFileSync('pg_dump', ['--no-owner', '--no-acl', backupUrl.toString()], { encoding: 'utf8', maxBuffer: 64e6 });
  assert.ok(dump.includes((await proofs())[0].email_code));
  await q('DROP SCHEMA public CASCADE');
  execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q'], { input: `CREATE SCHEMA IF NOT EXISTS public;\n${dump.replace(/^CREATE SCHEMA public;$/m, '')}`, stdio: ['pipe', 'pipe', 'pipe'] });
  psqlFile(...APP_ROLE);
  psqlFile('scripts', 'sql', 'papel-do-backup.sql');
  await least();
  assert.equal((await proofs()).length, 1);
  await denied(asApp, 'DELETE FROM acceptance_proofs');
  await q('DELETE FROM acceptance_proofs'); // o dono das migrações pode

  // ---------- O script de conferência ----------
  const check = (input, { args = [], url = dbUrl, key = KEY } = {}) => {
    const r = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'acceptance-proof-check.js'), ...args], {
      input, encoding: 'utf8', timeout: 20000,
      env: { PATH: process.env.PATH, DATABASE_URL: url, DATABASE_SSL: 'disable', ACCEPTANCE_PROOF_KEY: key }
    });
    assert.doesNotMatch(r.stdout + r.stderr, /conferir@|exemplo\.test/i, 'nunca mostra o e-mail');
    return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  await leave(await user({ email: 'conferir@exemplo.test' }));
  process.env.ACCEPTANCE_PROOF_KEY = OLD_KEY;
  await leave(await user({ email: 'antiga@exemplo.test' }));
  process.env.ACCEPTANCE_PROOF_KEY = KEY;
  const found = check(' Conferir@Exemplo.test \n');
  assert.equal(found.status, 0, found.err);
  assert.match(found.out, /^Termos beta-4, aceitos em 2026-12-11T10:20:30\.123Z \(UTC\)\. Idade: 18\+ autodeclarado\. Guardado até \d{4}-\d\d-\d\d\.$/);
  assert.match(check('outra@exemplo.test\n').out, /^Nenhuma prova para este e-mail com esta chave\.\nHá 1 prova\(s\) feita\(s\) com outra chave/);
  assert.match(check('antiga@exemplo.test\n', { key: OLD_KEY }).out, /^Termos beta-4/);
  assert.match(check('conferir@exemplo.test\n', { url: appUrl.toString() }).err, /não pode ler as provas/);
  assert.match(check('', { args: ['conferir@exemplo.test'] }).err, /Não escreva o e-mail no comando/);
  assert.match(check('conferir@exemplo.test\n', { key: '' }).err, /Falta ACCEPTANCE_PROOF_KEY/);
  for (const bad of ['', '\n', 'sem-arroba\n']) assert.deepEqual([check(bad).status, check(bad).out], [1, '']);
  assert.equal((await proofs()).length, 2, 'só lê');

  // ---------- Servidor antigo com a tabela, volta (só no ensaio) e de novo ----------
  const antigo = await user();
  await db.query('DELETE FROM users WHERE id = $1', [antigo]);
  assert.equal((await proofs()).length, 2);
  psqlFile('scripts', 'sql', '037-volta-so-ensaio.sql');
  assert.deepEqual(await leave(await user()), GONE);
  assert.match(check('conferir@exemplo.test\n').err, /falta aplicar a migração 037/);
  psqlFile(...MIGRATION);
  await least();
});
