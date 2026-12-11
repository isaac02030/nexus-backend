const { describe, test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

// Aviso de mensagem ligado de fábrica nas duplas novas (decisão de 07/12).
// O aceite de convite está em test/invites.test.js; aqui ficam a regra
// (só quem nunca escolheu) e o pareamento automático (tryMatchMission), que
// segue no código mesmo com MATCHING_ENABLED=false.
mock.method(Pool.prototype, 'query', async () => ({ rows: [] }));
const {
  MESSAGE_NOTICE_DEFAULT_SQL,
  MESSAGE_NOTICE_DEFAULT_VERSION,
  turnOnMessageNoticeForPair
} = require('../lib/message-notice-default');
const { tryMatchMission } = require('../routes/missions');

const norm = (sql) => String(sql).replace(/\s+/g, ' ').trim();

// Tabela users simulada: a condição «IS NULL» só vale se estiver no SQL.
function usersTable(initial) {
  const rows = new Map(Object.entries(initial).map(([id, v]) => [Number(id), { ...v }]));
  return {
    rows,
    apply(text, params) {
      const onlyNull = /AND message_notice_opt_in IS NULL$/.test(text);
      let rowCount = 0;
      for (const id of [params[0], params[1]].map(Number)) {
        const row = rows.get(id);
        if (!row) continue;
        if (onlyNull && row.opt_in !== null) continue;
        rows.set(id, { opt_in: true, at: 'agora', version: params[2] });
        rowCount += 1;
      }
      return { rows: [], rowCount };
    }
  };
}

describe('aviso de mensagem ligado de fábrica: a regra', () => {
  test('liga só quem nunca escolheu (NULL); desligado e ligado ficam como estão', async () => {
    const table = usersTable({
      1: { opt_in: null, at: null, version: null },
      2: { opt_in: false, at: 'ontem', version: 'avisos-beta-1' }
    });
    const queryable = { query: async (sql, params) => table.apply(norm(sql), params) };
    assert.equal(await turnOnMessageNoticeForPair(queryable, 1, 2), 1);
    assert.deepEqual(table.rows.get(1), { opt_in: true, at: 'agora', version: MESSAGE_NOTICE_DEFAULT_VERSION });
    assert.deepEqual(table.rows.get(2), { opt_in: false, at: 'ontem', version: 'avisos-beta-1' });
  });

  test('o SQL grava a hora do banco e a versão do padrão, nunca FALSE nem NULL', () => {
    const text = norm(MESSAGE_NOTICE_DEFAULT_SQL);
    assert.match(text, /message_notice_opt_in = TRUE/);
    assert.match(text, /message_notice_opt_in_at = NOW\(\)/);
    assert.match(text, /message_notice_opt_in_version = \$3/);
    assert.match(text, /WHERE id IN \(\$1, \$2\) AND message_notice_opt_in IS NULL$/);
    assert.notEqual(MESSAGE_NOTICE_DEFAULT_VERSION, 'avisos-beta-1', 'versão própria: dá para saber que veio do padrão');
    assert.ok(MESSAGE_NOTICE_DEFAULT_VERSION.length <= 40, 'cabe na coluna VARCHAR(40) da 010');
  });

  test('falha (antes da 010 ou banco fora) não lança: devolve 0', async () => {
    const missingColumn = { query: async () => { throw Object.assign(new Error('column does not exist'), { code: '42703' }); } };
    assert.equal(await turnOnMessageNoticeForPair(missingColumn, 1, 2), 0);
    const down = { query: async () => { throw new Error('connection refused'); } };
    assert.equal(await turnOnMessageNoticeForPair(down, 1, 2), 0);
    assert.equal(await turnOnMessageNoticeForPair(null, 1, 2), 0);
    assert.equal(await turnOnMessageNoticeForPair(down, null, 2), 0);
  });

  test('a rota do interruptor continua gravando a escolha da pessoa (FALSE vem só dela)', () => {
    const users = fs.readFileSync(path.join(__dirname, '..', 'routes', 'users.js'), 'utf8');
    assert.match(users, /\$\{column\} = \$\$\{params\.length\}, \$\{column\}_at = NOW\(\), \$\{column\}_version = \$2/);
    // Nenhum outro lugar do servidor grava FALSE no aviso de mensagem.
    for (const dir of ['routes', 'lib']) {
      for (const file of fs.readdirSync(path.join(__dirname, '..', dir))) {
        const src = fs.readFileSync(path.join(__dirname, '..', dir, file), 'utf8');
        assert.equal(/message_notice_opt_in\s*=\s*(FALSE|NULL)/i.test(src), false, `${dir}/${file} não desliga o aviso`);
      }
    }
  });
});

function mission(id, userId, extra = {}) {
  return {
    id, user_id: userId, partner_id: null, mode: 'solo', status: 'active',
    match_preference: 'parceiro', level: 'iniciante', category: 'estudo',
    duration_days: 30, created_at: new Date(Date.UTC(2026, 11, id)), ...extra
  };
}

function matchDb(missions, notice) {
  const queries = [];
  const byId = (id) => missions.find((m) => m.id === Number(id));
  async function query(sql, params = []) {
    const text = norm(sql);
    queries.push({ text, params });
    if (/^SELECT \* FROM missions WHERE id = \$1 AND user_id = \$2/.test(text)) {
      const m = byId(params[0]);
      const ok = m && m.user_id === Number(params[1]) && m.status === 'active' && m.mode === 'solo' && m.partner_id == null;
      return { rows: ok ? [{ ...m }] : [] };
    }
    if (/to_regclass\('public\.user_blocks'\)/.test(text)) return { rows: [{ ready: false }] };
    if (/^SELECT m\.\* FROM missions m WHERE m\.status = 'active' AND m\.mode = 'solo'/.test(text)) {
      const rows = missions.filter((m) => m.status === 'active' && m.mode === 'solo'
        && m.match_preference === params[0] && m.user_id !== Number(params[2]) && m.partner_id == null);
      return { rows: rows.slice(0, 1).map((m) => ({ ...m })) };
    }
    if (/^INSERT INTO mission_matches/.test(text)) return { rows: [{ started_at: new Date() }], rowCount: 1 };
    if (/^UPDATE missions SET mode = \$1, partner_id = \$2/.test(text)) {
      Object.assign(byId(params[2]), { mode: params[0], partner_id: Number(params[1]) });
      return { rows: [], rowCount: 1 };
    }
    if (/^UPDATE users SET message_notice_opt_in = TRUE/.test(text)) return notice.apply(text, params);
    return { rows: [] };
  }
  return { pool: { connect: async () => ({ query, release() {} }) }, queries };
}

describe('aviso de mensagem ligado de fábrica: pareamento automático', () => {
  test('Duo formado pelo pareamento liga o aviso dos dois (menos quem desligou), depois do COMMIT', async () => {
    const notice = usersTable({
      10: { opt_in: null, at: null, version: null },
      20: { opt_in: false, at: 'ontem', version: 'avisos-beta-1' }
    });
    const missions = [mission(1, 10), mission(2, 20)];
    const db = matchDb(missions, notice);
    const result = await tryMatchMission(missions[0], 10, db.pool);
    assert.ok(result, 'o par se formou');
    assert.equal(notice.rows.get(10).opt_in, true);
    assert.equal(notice.rows.get(20).opt_in, false, 'negado: quem desligou não é religado');
    const commit = db.queries.findIndex((q) => q.text === 'COMMIT');
    const update = db.queries.findIndex((q) => /^UPDATE users SET message_notice_opt_in/.test(q.text));
    assert.ok(update > commit);
    assert.deepEqual(db.queries[update].params.slice(0, 2), [10, 20]);
  });

  test('Rival pelo pareamento também liga', async () => {
    const notice = usersTable({ 10: { opt_in: null }, 20: { opt_in: null } });
    const missions = [mission(1, 10, { match_preference: 'rival' }), mission(2, 20, { match_preference: 'rival' })];
    const db = matchDb(missions, notice);
    assert.ok(await tryMatchMission(missions[0], 10, db.pool));
    assert.equal(notice.rows.get(10).opt_in, true);
    assert.equal(notice.rows.get(20).opt_in, true);
  });

  test('negado: sem par encontrado, nada muda', async () => {
    const notice = usersTable({ 10: { opt_in: null } });
    const missions = [mission(1, 10)];
    const db = matchDb(missions, notice);
    assert.equal(await tryMatchMission(missions[0], 10, db.pool), null);
    assert.equal(notice.rows.get(10).opt_in, null);
    assert.equal(db.queries.some((q) => /message_notice_opt_in/.test(q.text)), false);
  });

  test('negado: antes da 010 o par se forma do mesmo jeito', async () => {
    const missions = [mission(1, 10), mission(2, 20)];
    const db = matchDb(missions, { apply() { throw Object.assign(new Error('column does not exist'), { code: '42703' }); } });
    const result = await tryMatchMission(missions[0], 10, db.pool);
    assert.ok(result);
    assert.equal(missions[0].partner_id, 20);
  });
});
