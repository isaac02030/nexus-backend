// Limpeza dos dados antigos (lib/old-data-cleanup.js), com banco simulado: o
// que cada comando pode tocar, os lotes, o erro isolado e o log sem dados.
// Os prazos e as linhas de verdade: test/old-data-cleanup-pg.test.js.
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.OLD_DATA_CLEANUP = 'on';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { KEPT_NOTICES, OLD_DATA_STEPS, sweepOldData } = require('../lib/old-data-cleanup');

const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
const nameOf = (sql) => OLD_DATA_STEPS.find((s) => s.sql === sql).name;
const fakeDb = (respond) => {
  const calls = [];
  return { calls, query: async (sql, params) => { calls.push({ name: nameOf(sql), params }); return respond(nameOf(sql)); } };
};
async function silently(fn) {
  const lines = [];
  const add = (...args) => { lines.push(args.join(' ')); };
  const mocks = [mock.method(console, 'log', add), mock.method(console, 'error', add)];
  try { return { result: await fn(), lines }; } finally { mocks.forEach((m) => m.mock.restore()); }
}

test('só muda os seis campos e só apaga linhas de quatro tabelas', () => {
  const changes = OLD_DATA_STEPS.map((s) => norm(s.sql).split(' ) ').pop());
  assert.deepEqual(changes, [
    'UPDATE checkins SET note = NULL FROM lote WHERE checkins.id = lote.id',
    'UPDATE checkins SET relapse = FALSE FROM lote WHERE checkins.id = lote.id',
    'UPDATE missions SET urge_plan = NULL FROM lote WHERE missions.id = lote.id',
    'UPDATE missions SET commitment_window = NULL FROM lote WHERE missions.id = lote.id',
    'UPDATE missions SET user_contact = NULL FROM lote WHERE missions.id = lote.id',
    'UPDATE missions SET partner_contact = NULL FROM lote WHERE missions.id = lote.id',
    'DELETE FROM notification_log USING lote WHERE notification_log.id = lote.id',
    'DELETE FROM moderation_decisions USING lote WHERE moderation_decisions.id = lote.id',
    'DELETE FROM report_outcomes USING lote WHERE report_outcomes.id = lote.id',
    'DELETE FROM acceptance_proofs WHERE apagar_em <= NOW()'
  ]);
  for (const s of OLD_DATA_STEPS) {
    const sql = norm(s.sql);
    assert.equal((sql.match(/\b(UPDATE \w+ SET|DELETE FROM|INSERT|TRUNCATE)\b/g) || []).length, 1, s.name);
    if (s.whole) { assert.equal(s.name, 'provas_vencidas'); continue; }
    assert.match(sql, /LIMIT \$1 FOR (NO KEY )?UPDATE OF \w+ SKIP LOCKED/, s.name);
    if (!['avisos', 'decisoes', 'resultados_de_denuncias'].includes(s.name)) assert.match(sql, /m\.status IN \('completed', 'abandoned', 'active'\) AND m\.ends_at <= /, s.name);
  }
  assert.deepEqual([...KEPT_NOTICES], ['volta', 'direction_switch']);
});

test('quem lê o registro de avisos: consulta nova pede rever KEPT_NOTICES', () => {
  const root = path.join(__dirname, '..');
  const readers = {};
  for (const dir of ['lib', 'routes']) {
    for (const f of fs.readdirSync(path.join(root, dir)).filter((n) => n.endsWith('.js'))) {
      const n = (fs.readFileSync(path.join(root, dir, f), 'utf8').match(/(FROM|JOIN|INTO) notification_log\b/g) || []).length;
      if (n) readers[`${dir}/${f}`] = n;
    }
  }
  assert.deepEqual(readers, {
    'lib/account-deletion.js': 2, 'lib/old-data-cleanup.js': 2,
    'routes/messages.js': 1, 'routes/missions.js': 1, 'routes/notifications.js': 6
  });
});

test('lotes: repete enquanto vem cheio e para no teto', async () => {
  let left = 5;
  const d = fakeDb((name) => {
    if (name !== 'notas') return { rowCount: 0 };
    const n = Math.min(left, 2);
    left -= n;
    return { rowCount: n };
  });
  const { result } = await silently(() => sweepOldData(d, { batchSize: 2 }));
  assert.equal(result.notas, 5);
  assert.equal(d.calls.filter((c) => c.name === 'notas').length, 3);
  assert.ok(d.calls.every((c) => c.name === 'provas_vencidas' || c.params[0] === 2));

  const endless = fakeDb(() => ({ rowCount: 2 }));
  await silently(() => sweepOldData(endless, { batchSize: 2, maxBatches: 3 }));
  // O das provas não tem lote: uma vez só, sem parâmetro.
  assert.equal(endless.calls.length, 3 * (OLD_DATA_STEPS.length - 1) + 1);
  assert.deepEqual(endless.calls.filter((c) => c.name === 'provas_vencidas').map((c) => c.params), [[]]);
});

test('erro em qualquer passo: os outros rodam, nada sobe, e o log não tem o texto do erro', async () => {
  for (const broken of OLD_DATA_STEPS.map((s) => s.name)) {
    const d = fakeDb((name) => {
      if (name === broken) throw Object.assign(new Error('texto privado da pessoa'), { code: '57014', detail: 'texto privado' });
      return { rowCount: 1 };
    });
    const { result, lines } = await silently(() => sweepOldData(d));
    for (const s of OLD_DATA_STEPS) assert.equal(result[s.name], s.name === broken ? 0 : 1, `${broken}: ${s.name}`);
    assert.deepEqual(lines, [
      `Limpeza dos dados antigos falhou (${broken}): 57014`,
      `Limpeza dos dados antigos: ${JSON.stringify(result)}`
    ]);
  }
});

test('coluna que falta não vai para o log; nada a limpar não gera linha', async () => {
  const d = fakeDb((name) => {
    if (name === 'plano_de_vontade') throw Object.assign(new Error('x'), { code: '42703' });
    return { rowCount: 0 };
  });
  const { lines } = await silently(() => sweepOldData(d));
  assert.deepEqual(lines, []);
});

test('a rotina de hora em hora roda todos os passos', async () => {
  const seen = [];
  const pool = mock.method(Pool.prototype, 'query', withAuthDb(async (sql) => { seen.push(sql); return { rows: [], rowCount: 0 }; }));
  try {
    await require('../routes/notifications').runMissionContextSweep();
  } finally { pool.mock.restore(); }
  for (const s of OLD_DATA_STEPS) assert.ok(seen.includes(s.sql), s.name);
});

test('interruptor: só «on» liga; fora disso nem consulta o banco', async () => {
  const d = fakeDb(() => ({ rowCount: 1 }));
  try {
    for (const value of [undefined, '', 'true', 'off', 'ON', ' on ', '1']) {
      if (value === undefined) delete process.env.OLD_DATA_CLEANUP;
      else process.env.OLD_DATA_CLEANUP = value;
      const { result, lines } = await silently(() => sweepOldData(d));
      assert.deepEqual([result, lines, d.calls.length], [{}, [], 0], String(value));
    }
  } finally { process.env.OLD_DATA_CLEANUP = 'on'; }
  // Lido a cada rodada: ligar vale já na seguinte.
  await silently(() => sweepOldData(d));
  assert.equal(d.calls.length, OLD_DATA_STEPS.length);
});

test('ao subir, uma linha no log diz se está ligada, sem repetir o valor', () => {
  const start = (value) => {
    const env = { ...process.env, NODE_ENV: 'development' };
    delete env.OLD_DATA_CLEANUP;
    if (value !== undefined) env.OLD_DATA_CLEANUP = value;
    const out = execFileSync(process.execPath, ['-e', "require('./routes/notifications'); process.exit(0)"],
      { cwd: path.join(__dirname, '..'), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split('\n').filter((l) => l.startsWith('Limpeza dos dados antigos'));
  };
  assert.deepEqual(start('on'), ['Limpeza dos dados antigos: ligada.']);
  for (const value of [undefined, 'true']) assert.deepEqual(start(value), ['Limpeza dos dados antigos: desligada (OLD_DATA_CLEANUP não é «on»).']);
});
