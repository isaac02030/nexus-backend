const { describe, test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

// Item 5 da auditoria: Duo e Rival só formam par entre missões com a mesma
// duração (7, 14 ou 30 dias). Missão antiga sem duration_days conta como 30.
// Banco simulado: a busca do par só filtra pela duração quando o SQL tem a
// condição. Se alguém tirar a condição, os casos negados passam a falhar.
mock.method(Pool.prototype, 'query', async () => ({ rows: [] }));
const { tryMatchMission } = require('../routes/missions');

function mission(id, userId, durationDays, extra = {}) {
  return {
    id,
    user_id: userId,
    partner_id: null,
    mode: 'solo',
    status: 'active',
    match_preference: 'parceiro',
    level: 'iniciante',
    category: 'estudo',
    duration_days: durationDays,
    created_at: new Date(Date.UTC(2026, 11, id)),
    ...extra
  };
}

function makeDb(missions) {
  const queries = [];
  const byId = (id) => missions.find((m) => m.id === Number(id));

  async function query(sql, params = []) {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    queries.push({ text, params });

    if (/^SELECT \* FROM missions WHERE id = \$1 AND user_id = \$2/.test(text)) {
      const m = byId(params[0]);
      const ok = m && m.user_id === Number(params[1]) && m.status === 'active'
        && m.mode === 'solo' && m.partner_id == null;
      return { rows: ok ? [{ ...m }] : [] };
    }
    if (/to_regclass\('public\.user_blocks'\)/.test(text)) return { rows: [{ ready: false }] };
    if (/^SELECT m\.\* FROM missions m WHERE m\.status = 'active' AND m\.mode = 'solo'/.test(text)) {
      const sameDuration = /AND COALESCE\(m\.duration_days, 30\) = \$5/.test(text);
      const rows = missions
        .filter((m) => m.status === 'active' && m.mode === 'solo'
          && m.match_preference === params[0]
          && m.user_id !== Number(params[2])
          && m.partner_id == null
          && (!sameDuration || (m.duration_days ?? 30) === params[4]))
        .sort((a, b) => a.created_at - b.created_at);
      return { rows: rows.slice(0, 1).map((m) => ({ ...m })) };
    }
    if (/^INSERT INTO mission_matches/.test(text)) return { rows: [{ started_at: new Date() }], rowCount: 1 };
    if (/^UPDATE missions SET mode = \$1, partner_id = \$2, pair_started_at = NOW\(\) WHERE id = \$3$/.test(text)) {
      Object.assign(byId(params[2]), { mode: params[0], partner_id: Number(params[1]) });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [] };
  }

  const pool = { connect: async () => ({ query, release() {} }) };
  const candidateQuery = () => queries.find((q) => /^SELECT m\.\* FROM missions m/.test(q.text));
  return { pool, candidateQuery };
}

async function tryPair(missions) {
  const db = makeDb(missions);
  const result = await tryMatchMission(missions[0], missions[0].user_id, db.pool);
  return { result, candidate: db.candidateQuery() };
}

describe('tryMatchMission: Duo e Rival só casam missões com a mesma duração', () => {
  test('14 dias com 14 dias: casa', async () => {
    const missions = [mission(1, 10, 14), mission(2, 20, 14)];
    const { candidate } = await tryPair(missions);
    assert.equal(missions[0].partner_id, 20);
    assert.equal(missions[1].partner_id, 10);
    assert.equal(candidate.params[4], 14);
  });

  test('negado: 7 dias não casa com 30 dias', async () => {
    const missions = [mission(1, 10, 7), mission(2, 20, 30)];
    const { result } = await tryPair(missions);
    assert.equal(result, null);
    assert.equal(missions[0].partner_id, null);
    assert.equal(missions[1].partner_id, null);
  });

  test('negado no Rival: 30 dias não casa com 14 dias', async () => {
    const missions = [
      mission(1, 10, 30, { match_preference: 'rival' }),
      mission(2, 20, 14, { match_preference: 'rival' })
    ];
    const { result } = await tryPair(missions);
    assert.equal(result, null);
    assert.equal(missions[1].partner_id, null);
  });

  test('entre várias, escolhe a de mesma duração mesmo havendo outra mais antiga', async () => {
    const missions = [mission(5, 10, 14), mission(1, 20, 7), mission(3, 30, 14)];
    await tryPair(missions);
    assert.equal(missions[1].partner_id, null);
    assert.equal(missions[2].partner_id, 10);
  });

  test('missão antiga sem duração conta como 30 e casa com 30', async () => {
    const missions = [mission(1, 10, null), mission(2, 20, 30)];
    const { candidate } = await tryPair(missions);
    assert.equal(candidate.params[4], 30);
    assert.equal(missions[1].partner_id, 10);
  });

  test('missão de 30 dias casa com candidata antiga sem duração', async () => {
    const missions = [mission(1, 10, 30), mission(2, 20, null)];
    await tryPair(missions);
    assert.equal(missions[1].partner_id, 10);
  });

  test('negado: missão antiga sem duração não casa com 7 dias', async () => {
    const missions = [mission(1, 10, null), mission(2, 20, 7)];
    const { result } = await tryPair(missions);
    assert.equal(result, null);
    assert.equal(missions[1].partner_id, null);
  });

  test('o SQL da busca do par tem o filtro de duração', async () => {
    const missions = [mission(1, 10, 7), mission(2, 20, 7)];
    const { candidate } = await tryPair(missions);
    assert.match(candidate.text, /AND COALESCE\(m\.duration_days, 30\) = \$5/);
    assert.equal(candidate.params.length, 5);
    assert.equal(candidate.params[4], 7);
  });
});

describe('tryMatchMission: missão de parar não entra no Rival (Parte 5)', () => {
  test('negado: quem procura Rival com missão de parar não casa', async () => {
    const missions = [
      mission(1, 10, 30, { match_preference: 'rival', direction: 'menos' }),
      mission(2, 20, 30, { match_preference: 'rival' })
    ];
    const { result } = await tryPair(missions);
    assert.equal(result, null);
    assert.equal(missions[0].partner_id, null);
    assert.equal(missions[1].partner_id, null);
  });

  test('negado: missão de parar achada como candidata ao Rival não casa', async () => {
    const missions = [
      mission(1, 10, 30, { match_preference: 'rival' }),
      mission(2, 20, 30, { match_preference: 'rival', direction: 'menos' })
    ];
    const { result } = await tryPair(missions);
    assert.equal(result, null);
    assert.equal(missions[1].partner_id, null);
  });

  test('controle: no Duo a missão de parar casa normalmente', async () => {
    const missions = [
      mission(1, 10, 30, { direction: 'menos' }),
      mission(2, 20, 30, { direction: 'menos' })
    ];
    await tryPair(missions);
    assert.equal(missions[0].partner_id, 20);
  });
});
