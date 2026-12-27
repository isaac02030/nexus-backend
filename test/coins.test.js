// Moedas (migrações 030 e 031): ganho no registro do dia, saldo, troca e uso; cantinho.
// Banco simulado; a hora é controlada com mock.timers. Sem segredo real.
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { NOTE_CONSENT_SQL, consentRows } = require('./helpers/note-consent-db');
const {
  SHAPES, ITEMS, ITEM_BY_KEY, PLACE_LIMITS, PERMISSION_WARNING, validDateKey, previousDateKey, awardDayCoin, coinState, placeItem
} = require('../lib/coins');
const { missingText } = require('../routes/coins');
const { ACCOUNT_DELETION_STEPS } = require('../lib/account-deletion');

const ROOT = path.join(__dirname, '..');
const ler = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const norm = (sql) => String(sql).replace(/\s+/g, ' ').trim();

describe('datas e preços', () => {
  test('preços no servidor: padrão 0, Bolinha 7, Folha 14, Arco 21, Costura 9', () => {
    assert.deepEqual(SHAPES.map((s) => [s.key, s.price]), [['padrao', 0], ['bolinha', 7], ['folha', 14], ['arco', 21], ['costura', 9]]);
  });

  test('itens aprovados: caneca 4 e vaso 8 no chão, gorro 14 na cabeça, cachecol 12 no pescoço', () => {
    assert.deepEqual(ITEMS.map((i) => [i.key, i.price, i.place]),
      [['caneca', 4, 'chao'], ['vaso', 8, 'chao'], ['gorro', 14, 'cabeca'], ['cachecol', 12, 'pescoco']]);
  });

  // Peça publicada nunca sai nem muda de nome: quem trocou moedas por ela a
  // perderia. Peça nova: ACRESCENTE aqui. Nunca tire nem renomeie uma linha.
  test('negado: tirar ou renomear item ou forma que já pode ter sido trocado', () => {
    const ITENS_PUBLICADOS = ['caneca', 'vaso', 'gorro', 'cachecol'];
    const FORMAS_PUBLICADAS = ['bolinha', 'folha', 'arco', 'costura'];
    assert.deepEqual(ITEMS.map((i) => i.key).sort(), [...ITENS_PUBLICADOS].sort());
    assert.deepEqual(SHAPES.filter((s) => s.price > 0).map((s) => s.key).sort(), [...FORMAS_PUBLICADAS].sort());
  });

  test('o banco aceita toda peça da lista e o cantinho cheio sem outra migração', () => {
    const sql = ler('migrations/031_cantinho.sql');
    const teto = Number(/CHECK \(cardinality\(cantinho_items\) <= (\d+)\)/.exec(sql)[1]);
    assert.ok(Object.values(PLACE_LIMITS).reduce((a, n) => a + n, 0) <= teto);
    for (const i of ITEMS) {
      assert.match('item:' + i.key, /^item:[a-z]{3,20}$/);
      assert.ok(PLACE_LIMITS[i.place] >= 1, i.key);
    }
  });

  test('data válida e a anterior no calendário', () => {
    assert.equal(validDateKey('2026-12-22'), '2026-12-22');
    for (const v of ['2026-02-30', '2026-13-01', '22/12/2026', '2026-12-2', null, 20261222]) assert.equal(validDateKey(v), null);
    assert.equal(previousDateKey('2027-01-01'), '2026-12-31');
    assert.equal(previousDateKey('2028-03-01'), '2028-02-29');
    assert.equal(previousDateKey('x'), null);
  });

  test('texto do que falta', () => {
    assert.equal(missingText(1), 'Falta 1 pegada.');
    assert.equal(missingText(3), 'Faltam 3 pegadas.');
  });

  test('coinState: o que falta por forma, padrão sempre sua', () => {
    const st = coinState(9, new Set(['padrao', 'bolinha']), 'bolinha');
    assert.equal(st.balance, 9);
    assert.equal(st.in_use, 'bolinha');
    assert.deepEqual(st.shapes.map((s) => [s.key, s.owned, s.in_use, s.missing]),
      [['padrao', true, false, 0], ['bolinha', true, true, 0], ['folha', false, false, 5], ['arco', false, false, 12]]);
    assert.deepEqual(st.items, []); // sem a 031: sem itens e sem a costura
  });

  test('coinState com a 031: a costura e os itens, com o que falta', () => {
    const st = coinState(5, new Set(['padrao']), 'padrao', { owned: new Set(['vaso']), inUse: ['vaso'] });
    assert.deepEqual(st.shapes[4], { key: 'costura', price: 9, owned: false, in_use: false, missing: 4 });
    assert.deepEqual(st.items, [
      { key: 'caneca', price: 4, place: 'chao', owned: false, in_use: false, missing: 0 },
      { key: 'vaso', price: 8, place: 'chao', owned: true, in_use: true, missing: 0 },
      { key: 'gorro', price: 14, place: 'cabeca', owned: false, in_use: false, missing: 9 },
      { key: 'cachecol', price: 12, place: 'pescoco', owned: false, in_use: false, missing: 7 }
    ]);
  });

  test('negado: 2 na cabeça, 2 no pescoço, 3 no chão e o mesmo item duas vezes', () => {
    const catalogo = new Map([...ITEM_BY_KEY, ['bone', { place: 'cabeca' }], ['lenco', { place: 'pescoco' }], ['livros', { place: 'chao' }]]);
    assert.deepEqual(placeItem([], 'gorro', catalogo), ['gorro']);
    assert.equal(placeItem(['gorro'], 'bone', catalogo), null);
    assert.deepEqual(placeItem(['gorro'], 'cachecol', catalogo), ['gorro', 'cachecol']);
    assert.equal(placeItem(['cachecol'], 'lenco', catalogo), null);
    assert.deepEqual(placeItem(['caneca', 'gorro'], 'vaso', catalogo), ['caneca', 'gorro', 'vaso']);
    assert.equal(placeItem(['caneca', 'vaso'], 'livros', catalogo), null);
    assert.deepEqual(placeItem(['caneca', 'vaso'], 'caneca', catalogo), ['caneca', 'vaso']);
  });
});

describe('awardDayCoin (dentro da transação)', () => {
  function cliente(resposta) {
    const log = [];
    return {
      log,
      async query(sql, params) {
        const t = norm(sql);
        log.push({ t, params });
        if (/^INSERT INTO coin_ledger/.test(t)) return resposta(params);
        return { rows: [] };
      }
    };
  }

  test('ganha 1, com SAVEPOINT, só a data na chave', async () => {
    const c = cliente(() => ({ rows: [{ id: 1 }] }));
    assert.equal(await awardDayCoin(c, 5, '2026-12-22'), 1);
    assert.deepEqual(c.log.map((l) => l.t.split(' (')[0].slice(0, 40)), [
      'SAVEPOINT moeda_do_dia', 'INSERT INTO coin_ledger', 'RELEASE SAVEPOINT moeda_do_dia'
    ]);
    assert.deepEqual(c.log[1].params, [5, 'dia:2026-12-22']);
    assert.match(c.log[1].t, /VALUES \(\$1, 1, 'dia', \$2\) ON CONFLICT \(user_id, source_key\) DO NOTHING/);
  });

  test('negado: a mesma data de novo não paga (conflito = 0)', async () => {
    const c = cliente(() => ({ rows: [] }));
    assert.equal(await awardDayCoin(c, 5, '2026-12-22'), 0);
  });

  test('sem a 030 (42P01): desfaz só o SAVEPOINT e devolve 0', async () => {
    const c = cliente(() => { throw Object.assign(new Error('x'), { code: '42P01' }); });
    assert.equal(await awardDayCoin(c, 5, '2026-12-22'), 0);
    assert.equal(c.log[c.log.length - 1].t, 'ROLLBACK TO SAVEPOINT moeda_do_dia');
  });

  test('sem permissão (42501): desfaz só o SAVEPOINT, devolve 0 e avisa no log sem dado pessoal', async (t) => {
    const avisos = [];
    t.mock.method(console, 'warn', (...a) => { avisos.push(a.join(' ')); });
    const c = cliente(() => { throw Object.assign(new Error('permission denied for table coin_ledger'), { code: '42501' }); });
    assert.equal(await awardDayCoin(c, 5, '2026-12-22'), 0);
    assert.equal(c.log[c.log.length - 1].t, 'ROLLBACK TO SAVEPOINT moeda_do_dia');
    assert.deepEqual(avisos, [PERMISSION_WARNING]);
    assert.doesNotMatch(avisos[0], /2026-12-22|\b5\b|dia:/);
  });

  test('negado: outro erro sobe (o registro inteiro é desfeito)', async () => {
    const c = cliente(() => { throw Object.assign(new Error('x'), { code: '57014' }); });
    await assert.rejects(awardDayCoin(c, 5, '2026-12-22'), { code: '57014' });
  });

  test('negado: data inválida não grava nada', async () => {
    const c = cliente(() => ({ rows: [{ id: 1 }] }));
    assert.equal(await awardDayCoin(c, 5, null), 0);
    assert.equal(await awardDayCoin(c, 5, '2026-02-30'), 0);
    assert.equal(c.log.length, 0);
  });
});

// ---------- banco simulado com estado ----------
const db = {
  ledger: [], shape: {}, users: new Set([1, 2]), falhaMoeda: null, falhaCoins: null, missoes: {}, checkins: [], queries: [],
  consentSaude: true, tem031: false, cantinho: {}
};
let proximoId = 1;

function saldo(uid) { return db.ledger.filter((l) => l.user_id === uid).reduce((a, l) => a + l.amount, 0); }

function handle(sql, params = []) {
  const t = norm(sql);
  db.queries.push(t);
  if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(t) || /SAVEPOINT/.test(t)) return { rows: [] };
  if (/coin_ledger|trail_shape|cantinho_items/.test(t) && db.falhaCoins) throw db.falhaCoins;
  // moedas
  if (/^INSERT INTO coin_ledger/.test(t)) {
    if (/'dia'/.test(t) && db.falhaMoeda) throw db.falhaMoeda;
    const uid = Number(params[0]);
    const amount = /'dia'/.test(t) ? 1 : Number(params[1]);
    const key = /'dia'/.test(t) ? params[1] : params[3];
    if (db.ledger.some((l) => l.user_id === uid && l.source_key === key)) return { rows: [] };
    db.ledger.push({ id: proximoId++, user_id: uid, amount, reason: key.split(':')[0], source_key: key, created_at: new Date() });
    return { rows: [{ id: proximoId }] };
  }
  if (/^SELECT COALESCE\(SUM\(amount\), 0\)::int AS balance FROM coin_ledger WHERE user_id = \$1$/.test(t)) {
    return { rows: [{ balance: saldo(Number(params[0])) }] };
  }
  if (/^SELECT source_key FROM coin_ledger WHERE user_id = \$1 AND reason = 'forma'$/.test(t)) {
    return { rows: db.ledger.filter((l) => l.user_id === Number(params[0]) && l.reason === 'forma') };
  }
  if (/^SELECT source_key FROM coin_ledger WHERE user_id = \$1 AND reason = 'item'$/.test(t)) {
    return { rows: db.ledger.filter((l) => l.user_id === Number(params[0]) && l.reason === 'item') };
  }
  if (/^SELECT to_jsonb\(u\) \? 'cantinho_items' AS ready/.test(t)) {
    return { rows: [db.tem031 ? { ready: true, items: db.cantinho[Number(params[0])] || null } : { ready: false, items: null }] };
  }
  if (/^UPDATE users SET cantinho_items = \$1, updated_at = NOW\(\) WHERE id = \$2$/.test(t)) {
    if (!db.tem031) throw Object.assign(new Error('x'), { code: '42703' });
    db.cantinho[Number(params[1])] = params[0];
    return { rows: [], rowCount: 1 };
  }
  if (/^SELECT reason, source_key, amount, created_at FROM coin_ledger WHERE user_id = \$1/.test(t)) {
    return { rows: db.ledger.filter((l) => l.user_id === Number(params[0])).slice().reverse() };
  }
  if (/^SELECT trail_shape FROM users WHERE id = \$1( FOR UPDATE)?$/.test(t)) {
    const uid = Number(params[0]);
    return { rows: db.users.has(uid) ? [{ trail_shape: db.shape[uid] || null }] : [] };
  }
  if (/^UPDATE users SET trail_shape = \$1/.test(t)) {
    db.shape[Number(params[1])] = params[0];
    return { rows: [], rowCount: 1 };
  }
  // registro do dia (molde de test/registrar-ontem.test.js)
  if (NOTE_CONSENT_SQL.test(t)) return consentRows(true);
  if (/health_consent_at/.test(t)) return { rows: [{ has_column: true, decided_at: db.consentSaude ? '2026-12-01T10:00:00Z' : null, version: 'x' }] };
  if (/FROM missions/i.test(t)) {
    const m = db.missoes[Number(params[0])];
    return { rows: m ? [{ ...m }] : [] };
  }
  if (/FROM users/i.test(t)) return { rows: [{ timezone: 'Europe/Lisbon', reminder_time: '08:00' }] };
  if (/^SELECT completed FROM checkins/i.test(t)) {
    const c = db.checkins.find((x) => x.mission_id === Number(params[0]) && x.day_number === Number(params[2]));
    return { rows: c ? [{ completed: true }] : [] };
  }
  if (/^SELECT day_number FROM checkins/i.test(t)) return { rows: [] };
  if (/^INSERT INTO checkins/i.test(t)) {
    const row = { id: proximoId++, mission_id: Number(params[0]), user_id: Number(params[1]), day_number: Number(params[2]), completed: true, created_at: new Date() };
    if (/logged_late/.test(t)) row.logged_late = true;
    if (/relapse/.test(t)) row.relapse = true;
    db.checkins.push(row);
    return { rows: [row] };
  }
  return { rows: [], rowCount: 0 };
}

function missao(id, extra = {}) {
  return {
    id, user_id: 1, partner_id: null, duration_days: 30, status: 'active', proof_mode: 'self_report', title: 'Ler',
    started_at: new Date(Date.now() - 9 * 86400000).toISOString(), mission_weekdays: null, ...extra
  };
}

const app = express();
app.use(express.json());
app.use('/api/checkins', require('../routes/checkins'));
app.use('/api/coins', require('../routes/coins'));

let server;
let baseUrl;
const token = (id = 1) => jwt.sign({ userId: id }, process.env.JWT_SECRET, { expiresIn: '1h' });

async function pedir(metodo, caminho, corpo, tk = token()) {
  const headers = { 'Content-Type': 'application/json', 'X-Timezone': 'Europe/Lisbon' };
  if (tk) headers.Authorization = 'Bearer ' + tk;
  const r = await fetch(baseUrl + caminho, { method: metodo, headers, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
  const bruto = await r.text();
  return { status: r.status, body: bruto ? JSON.parse(bruto) : {} };
}

function darMoedas(uid, n) {
  for (let i = 0; i < n; i += 1) {
    const d = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    db.ledger.push({ id: proximoId++, user_id: uid, amount: 1, reason: 'dia', source_key: 'dia:' + d, created_at: new Date() });
  }
}

describe('moedas: rotas e registro (banco simulado)', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    db.ledger = []; db.shape = {}; db.falhaMoeda = null; db.falhaCoins = null; db.checkins = []; db.queries = [];
    db.consentSaude = true; db.tem031 = false; db.cantinho = {};
    db.missoes = { 7: missao(7), 8: missao(8, { title: 'Correr' }), 9: missao(9, { direction: 'menos' }) };
  });

  test('negado: sem login, as quatro rotas dão 401', async () => {
    for (const [m, p, b] of [['GET', '/api/coins'], ['GET', '/api/coins/ledger'], ['POST', '/api/coins/buy', { shape: 'bolinha' }], ['POST', '/api/coins/use', { shape: 'padrao' }]]) {
      const r = await pedir(m, p, b, null);
      assert.equal(r.status, 401, p);
    }
    assert.equal(db.ledger.length, 0);
  });

  test('vazio: saldo 0, padrão em uso', async () => {
    const r = await pedir('GET', '/api/coins');
    assert.equal(r.status, 200);
    assert.equal(r.body.balance, 0);
    assert.equal(r.body.in_use, 'padrao');
    assert.deepEqual(r.body.shapes.map((s) => s.key), ['padrao', 'bolinha', 'folha', 'arco']);
  });

  test('check-in ganha 1; repetir o dia e outra missão no mesmo dia não pagam de novo', async () => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-22T10:00:00Z') });
    try {
      db.missoes = { 7: missao(7), 8: missao(8) };
      const a = await pedir('POST', '/api/checkins', { mission_id: 7 });
      assert.equal(a.status, 201);
      assert.equal(a.body.coins_earned, 1);
      const b = await pedir('POST', '/api/checkins', { mission_id: 7 });
      assert.equal(b.status, 201);
      assert.equal(b.body.coins_earned, 0);
      const c = await pedir('POST', '/api/checkins', { mission_id: 8 });
      assert.equal(c.status, 201);
      assert.equal(c.body.coins_earned, 0);
      assert.deepEqual(db.ledger.map((l) => [l.user_id, l.source_key, l.amount]), [[1, 'dia:2026-12-22', 1]]);
    } finally { mock.timers.reset(); }
  });

  test('dia difícil ganha; «passei do limite» ganha igual e a chave é só a data', async () => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-22T10:00:00Z') });
    try {
      db.missoes = { 7: missao(7) };
      const d = await pedir('POST', '/api/checkins', { mission_id: 7, difficult: true, minimum_done: true });
      assert.equal(d.status, 201);
      assert.equal(d.body.coins_earned, 1);
    } finally { mock.timers.reset(); }
    db.ledger = []; db.checkins = [];
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-23T10:00:00Z') });
    try {
      db.missoes = { 9: missao(9, { direction: 'menos' }) };
      const r = await pedir('POST', '/api/checkins', { mission_id: 9, relapse: true });
      assert.equal(r.status, 201);
      assert.equal(r.body.coins_earned, 1);
      assert.deepEqual(db.ledger.map((l) => [l.reason, l.source_key]), [['dia', 'dia:2026-12-23']]);
      assert.equal(JSON.stringify(db.ledger).includes('relapse'), false);
      assert.equal(JSON.stringify(db.ledger).includes('limite'), false);
    } finally { mock.timers.reset(); }
  });

  test('negado: «passei do limite» sem o consentimento não grava nem paga', async () => {
    db.consentSaude = false;
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-23T10:00:00Z') });
    try {
      const r = await pedir('POST', '/api/checkins', { mission_id: 9, relapse: true });
      assert.equal(r.status, 403);
      assert.equal(db.ledger.length, 0);
    } finally { mock.timers.reset(); }
  });

  test('«ontem» paga a data de ontem (fuso da pessoa), uma vez', async () => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-01T11:00:00Z') });
    try {
      db.missoes = { 7: missao(7) };
      const r = await pedir('POST', '/api/checkins', { mission_id: 7, for_day: 'yesterday' });
      assert.equal(r.status, 201);
      assert.equal(r.body.coins_earned, 1);
      assert.deepEqual(db.ledger.map((l) => l.source_key), ['dia:2026-12-31']);
      // Hoje é outra data: paga também.
      const h = await pedir('POST', '/api/checkins', { mission_id: 7 });
      assert.equal(h.body.coins_earned, 1);
      assert.deepEqual(db.ledger.map((l) => l.source_key), ['dia:2026-12-31', 'dia:2027-01-01']);
    } finally { mock.timers.reset(); }
  });

  test('sem a 030: o registro funciona como hoje, sem moeda', async () => {
    db.falhaMoeda = Object.assign(new Error('x'), { code: '42P01' });
    const r = await pedir('POST', '/api/checkins', { mission_id: 7 });
    assert.equal(r.status, 201);
    assert.equal(r.body.coins_earned, 0);
    assert.ok(db.queries.includes('ROLLBACK TO SAVEPOINT moeda_do_dia'));
  });

  test('sem permissão na tabela de moedas (42501): o registro do dia é salvo, sem moeda', async (t) => {
    t.mock.method(console, 'warn', () => {});
    db.falhaMoeda = Object.assign(new Error('x'), { code: '42501' });
    const r = await pedir('POST', '/api/checkins', { mission_id: 7 });
    assert.equal(r.status, 201);
    assert.equal(r.body.coins_earned, 0);
    assert.ok(db.queries.includes('COMMIT'));
    assert.equal(db.checkins.length, 1);
  });

  test('negado: outro erro na moeda desfaz o registro inteiro (500)', async () => {
    db.falhaMoeda = Object.assign(new Error('x'), { code: '57014' });
    const r = await pedir('POST', '/api/checkins', { mission_id: 7 });
    assert.equal(r.status, 500);
    assert.ok(!db.queries.includes('COMMIT'));
    assert.ok(db.queries.includes('ROLLBACK'));
  });

  test('negado: troca de forma inválida ou da padrão = 400', async () => {
    for (const shape of ['padrao', 'estrela', '', null, 7, 'BOLINHA']) {
      const r = await pedir('POST', '/api/coins/buy', { shape });
      assert.equal(r.status, 400, String(shape));
      assert.equal(r.body.code, 'invalid_shape');
    }
    assert.equal(db.ledger.length, 0);
  });

  test('negado: sem saldo = 409 com o que falta, nada gravado', async () => {
    darMoedas(1, 6);
    let r = await pedir('POST', '/api/coins/buy', { shape: 'bolinha' });
    assert.equal(r.status, 409);
    assert.deepEqual(r.body, { error: 'Falta 1 pegada.', code: 'not_enough_coins', missing: 1 });
    r = await pedir('POST', '/api/coins/buy', { shape: 'arco' });
    assert.equal(r.body.error, 'Faltam 15 pegadas.');
    assert.equal(saldo(1), 6);
  });

  test('troca: trava a pessoa antes de ler o saldo; saldo cai; segunda vez = 409', async () => {
    darMoedas(1, 10);
    const r = await pedir('POST', '/api/coins/buy', { shape: 'bolinha' });
    assert.equal(r.status, 200);
    assert.equal(r.body.balance, 3);
    assert.equal(r.body.shapes.find((s) => s.key === 'bolinha').owned, true);
    assert.equal(r.body.in_use, 'padrao'); // trocar não muda a forma em uso
    const trava = db.queries.findIndex((q) => /^SELECT trail_shape FROM users WHERE id = \$1 FOR UPDATE$/.test(q));
    const leSaldo = db.queries.findIndex((q) => /SUM\(amount\)/.test(q));
    assert.ok(trava >= 0 && trava < leSaldo);
    assert.deepEqual(db.ledger.filter((l) => l.reason === 'forma').map((l) => [l.source_key, l.amount]), [['forma:bolinha', -7]]);
    const de2 = await pedir('POST', '/api/coins/buy', { shape: 'bolinha' });
    assert.equal(de2.status, 409);
    assert.equal(de2.body.code, 'already_owned');
    assert.equal(saldo(1), 3);
  });

  test('negado: o id vem do token; a troca de um não mexe no saldo do outro', async () => {
    darMoedas(2, 30);
    const r = await pedir('POST', '/api/coins/buy', { shape: 'bolinha', user_id: 2, userId: 2 });
    assert.equal(r.status, 409);
    assert.equal(saldo(2), 30);
  });

  test('usar: só forma trocada; padrão volta a NULL', async () => {
    let r = await pedir('POST', '/api/coins/use', { shape: 'folha' });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'not_owned');
    assert.equal(r.body.error, 'Troque as pegadas por essa forma antes de usar.');
    darMoedas(1, 14);
    await pedir('POST', '/api/coins/buy', { shape: 'folha' });
    r = await pedir('POST', '/api/coins/use', { shape: 'folha' });
    assert.equal(r.status, 200);
    assert.equal(r.body.in_use, 'folha');
    assert.equal(db.shape[1], 'folha');
    r = await pedir('POST', '/api/coins/use', { shape: 'padrao' });
    assert.equal(r.body.in_use, 'padrao');
    assert.equal(db.shape[1], null);
  });

  test('Meus dados: histórico só da pessoa, ganho só com a data', async () => {
    darMoedas(1, 7);
    darMoedas(2, 3);
    await pedir('POST', '/api/coins/buy', { shape: 'bolinha' });
    const r = await pedir('GET', '/api/coins/ledger');
    assert.equal(r.status, 200);
    assert.equal(r.body.entries.length, 8);
    assert.deepEqual(r.body.entries[0], { kind: 'forma', shape: 'bolinha', amount: -7, created_at: r.body.entries[0].created_at });
    assert.deepEqual(Object.keys(r.body.entries[1]).sort(), ['amount', 'created_at', 'date', 'kind']);
  });

  test('sem a 030: 503 calmo nas rotas de moedas', async () => {
    db.falhaCoins = Object.assign(new Error('x'), { code: '42P01' });
    for (const [m, p, b] of [['GET', '/api/coins'], ['GET', '/api/coins/ledger'], ['POST', '/api/coins/buy', { shape: 'bolinha' }]]) {
      const r = await pedir(m, p, b);
      assert.equal(r.status, 503, p);
      assert.equal(r.body.code, 'coins_unavailable');
    }
  });
});

describe('cantinho: itens e costura (banco simulado)', { concurrency: 1 }, () => {
  const item = (r, key) => r.body.items.find((i) => i.key === key);
  const comprar = (corpo, tk) => pedir('POST', '/api/coins/buy', corpo, tk);
  const usar = (corpo, tk) => pedir('POST', '/api/coins/use', corpo, tk);
  const emUso = (r) => r.body.items.filter((i) => i.in_use).map((i) => i.key);

  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    mock.restoreAll();
    await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    db.ledger = []; db.shape = {}; db.falhaMoeda = null; db.falhaCoins = null; db.queries = [];
    db.tem031 = true; db.cantinho = {};
  });

  test('negado: sem sessão, trocar, pôr e tirar dão 401 e nada muda', async () => {
    for (const [p, b] of [['buy', { item: 'caneca' }], ['use', { item: 'caneca' }], ['use', { item: 'caneca', on: false }]]) {
      assert.equal((await pedir('POST', '/api/coins/' + p, b, null)).status, 401);
    }
    assert.equal(db.ledger.length, 0);
    assert.deepEqual(db.cantinho, {});
  });

  test('GET: o que o site atual lê fica igual; items só acrescenta', async () => {
    darMoedas(1, 5);
    const r = await pedir('GET', '/api/coins');
    assert.deepEqual(Object.keys(r.body), ['balance', 'in_use', 'shapes', 'items']);
    assert.deepEqual(r.body.shapes.slice(0, 4), [
      { key: 'padrao', price: 0, owned: true, in_use: true, missing: 0 },
      { key: 'bolinha', price: 7, owned: false, in_use: false, missing: 2 },
      { key: 'folha', price: 14, owned: false, in_use: false, missing: 9 },
      { key: 'arco', price: 21, owned: false, in_use: false, missing: 16 }
    ]);
    assert.deepEqual(r.body.items.map((i) => i.key), ['caneca', 'vaso', 'gorro', 'cachecol']);
  });

  test('negado: item inexistente ou item junto com forma = 400', async () => {
    darMoedas(1, 30);
    for (const corpo of [{ item: 'trono' }, { item: '' }, { item: null }, { item: 7 }, { item: ['caneca'] },
      { item: 'CANECA' }, { item: '__proto__' }, { item: 'caneca', shape: 'bolinha' }]) {
      for (const pedido of [comprar, usar]) {
        const r = await pedido(corpo);
        assert.equal(r.status, 400, JSON.stringify(corpo));
        assert.equal(r.body.code, 'invalid_item');
      }
    }
    assert.equal((await usar({ item: 'caneca', on: 'nao' })).status, 400);
    assert.equal(saldo(1), 30);
  });

  test('negado: sem saldo = 409 com o que falta, nada gravado', async () => {
    darMoedas(1, 3);
    const r = await comprar({ item: 'caneca' });
    assert.equal(r.status, 409);
    assert.deepEqual(r.body, { error: 'Falta 1 pegada.', code: 'not_enough_coins', missing: 1 });
    assert.equal(saldo(1), 3);
  });

  test('troca: trava antes do saldo, desconta, não põe sozinho; o mesmo item de novo = 409', async () => {
    darMoedas(1, 10);
    const r = await comprar({ item: 'caneca' });
    assert.equal(r.status, 200);
    assert.equal(r.body.balance, 6);
    assert.deepEqual(item(r, 'caneca'), { key: 'caneca', price: 4, place: 'chao', owned: true, in_use: false, missing: 0 });
    const trava = db.queries.findIndex((q) => / FOR UPDATE$/.test(q));
    const leSaldo = db.queries.findIndex((q) => /SUM\(amount\)/.test(q));
    assert.ok(trava >= 0 && trava < leSaldo);
    const de2 = await comprar({ item: 'caneca' });
    assert.equal(de2.status, 409);
    assert.equal(de2.body.code, 'already_owned');
    assert.equal(saldo(1), 6);
  });

  test('pôr e tirar: grátis; pôr duas vezes não duplica; tirar o que não está não falha', async () => {
    darMoedas(1, 30);
    for (const k of ['caneca', 'vaso', 'gorro']) await comprar({ item: k });
    for (const k of ['caneca', 'caneca', 'gorro', 'vaso']) assert.equal((await usar({ item: k })).status, 200);
    assert.deepEqual(db.cantinho[1], ['caneca', 'gorro', 'vaso']);
    let r = await usar({ item: 'caneca', on: false });
    assert.deepEqual(emUso(r), ['vaso', 'gorro']);
    assert.equal(item(r, 'caneca').owned, true);
    r = await usar({ item: 'caneca', on: false });
    assert.equal(r.status, 200);
    await usar({ item: 'vaso', on: false });
    await usar({ item: 'gorro', on: false });
    assert.equal(db.cantinho[1], null);
    assert.equal(saldo(1), 4);
  });

  test('negado: usar sem ter = 403', async () => {
    const r = await usar({ item: 'gorro' });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'not_owned');
    assert.equal(r.body.error, 'Troque as pegadas por esse item antes de usar.');
    assert.deepEqual(db.cantinho, {});
  });

  test('negado: 2.º na cabeça, 2.º no pescoço e 3.º no chão = 409 e o cantinho fica como estava', async () => {
    ITEM_BY_KEY.set('bone', { key: 'bone', price: 1, place: 'cabeca' });
    ITEM_BY_KEY.set('lenco', { key: 'lenco', price: 1, place: 'pescoco' });
    ITEM_BY_KEY.set('livros', { key: 'livros', price: 1, place: 'chao' });
    try {
      darMoedas(1, 45);
      for (const k of ['caneca', 'vaso', 'gorro', 'cachecol', 'bone', 'lenco', 'livros']) assert.equal((await comprar({ item: k })).status, 200);
      for (const k of ['caneca', 'vaso', 'gorro', 'cachecol']) assert.equal((await usar({ item: k })).status, 200);
      for (const [k, texto] of [['bone', /cabeça/], ['lenco', /pescoço/], ['livros', /chão/]]) {
        const r = await usar({ item: k });
        assert.equal(r.status, 409);
        assert.equal(r.body.code, 'place_full');
        assert.match(r.body.error, texto);
      }
      assert.deepEqual(db.cantinho[1], ['caneca', 'vaso', 'gorro', 'cachecol']);
      await usar({ item: 'gorro', on: false });
      assert.equal((await usar({ item: 'bone' })).status, 200);
    } finally { ITEM_BY_KEY.delete('bone'); ITEM_BY_KEY.delete('lenco'); ITEM_BY_KEY.delete('livros'); }
  });

  test('negado: o cantinho é sempre o do token; id no corpo não vale', async () => {
    darMoedas(2, 10);
    await comprar({ item: 'caneca' }, token(2));
    await usar({ item: 'caneca' }, token(2));
    for (const b of [{ item: 'caneca', user_id: 2, userId: 2 }, { item: 'caneca', on: false, user_id: 2, userId: 2 }]) await usar(b);
    assert.equal((await comprar({ item: 'vaso', user_id: 2 })).status, 409);
    assert.deepEqual(db.cantinho[2], ['caneca']);
    assert.equal(saldo(2), 6);
    assert.deepEqual(emUso(await pedir('GET', '/api/coins')), []);
  });

  test('costura: troca por 9 e uso, como as outras formas', async () => {
    darMoedas(1, 9);
    assert.equal((await comprar({ shape: 'costura' })).body.balance, 0);
    assert.equal((await usar({ shape: 'costura' })).body.in_use, 'costura');
    assert.equal(db.shape[1], 'costura');
  });

  test('trocar ou usar uma forma não mexe no cantinho', async () => {
    darMoedas(1, 20);
    await comprar({ item: 'caneca' });
    await usar({ item: 'caneca' });
    assert.deepEqual(emUso(await comprar({ shape: 'bolinha' })), ['caneca']);
    assert.deepEqual(emUso(await usar({ shape: 'bolinha' })), ['caneca']);
    assert.deepEqual(db.cantinho[1], ['caneca']);
  });

  test('Meus dados: item sai como item, não como dia', async () => {
    darMoedas(1, 5);
    await comprar({ item: 'caneca' });
    const { entries } = (await pedir('GET', '/api/coins/ledger')).body;
    assert.deepEqual(entries[0], { kind: 'item', item: 'caneca', amount: -4, created_at: entries[0].created_at });
    assert.equal(entries.filter((e) => e.kind === 'dia').length, 5);
  });

  test('sem a 031: saldo e formas seguem; item e costura = 503 calmo, nada gravado', async () => {
    db.tem031 = false;
    darMoedas(1, 30);
    const g = await pedir('GET', '/api/coins');
    assert.equal(g.status, 200);
    assert.deepEqual(g.body.items, []);
    assert.deepEqual(g.body.shapes.map((s) => s.key), ['padrao', 'bolinha', 'folha', 'arco']);
    assert.equal((await comprar({ shape: 'bolinha' })).status, 200);
    assert.equal((await usar({ shape: 'bolinha' })).status, 200);
    for (const r of [await comprar({ item: 'caneca' }), await usar({ item: 'caneca' }), await usar({ item: 'caneca', on: false }),
      await comprar({ shape: 'costura' }), await usar({ shape: 'costura' })]) {
      assert.equal(r.status, 503);
      assert.equal(r.body.code, 'items_unavailable');
      assert.equal(r.body.error, 'Isso ainda não está disponível. Suas pegadas estão guardadas. Tente mais tarde.');
    }
    assert.equal(saldo(1), 23);
  });
});

describe('fora do portão 18+, fora do ranking e na exclusão da conta', () => {
  test('/api/coins é montada no server.js, fora de /api/communities, sem o portão', () => {
    assert.match(ler('server.js'), /app\.use\('\/api\/coins', coinRoutes\)/);
    assert.doesNotMatch(ler('routes/coins.js'), /adult/i);
  });

  test('negado: nenhuma consulta de comunidade, ranking ou par lê coin_ledger, trail_shape ou cantinho_items', () => {
    for (const f of ['routes/communities.js', 'routes/missions.js', 'routes/messages.js', 'lib/merit.js', 'routes/vertice.js', 'routes/community-missions.js']) {
      assert.doesNotMatch(ler(f), /coin_ledger|trail_shape|cantinho_items/, f);
    }
  });

  test('excluir a conta apaga as moedas (passo opcional antes da conta)', () => {
    const nomes = ACCOUNT_DELETION_STEPS.map((s) => s.name);
    const passo = ACCOUNT_DELETION_STEPS.find((s) => s.name === 'moedas');
    assert.equal(passo.optional, true);
    assert.equal(passo.sql, 'DELETE FROM coin_ledger WHERE user_id = $1');
    assert.ok(nomes.indexOf('moedas') < nomes.indexOf('conta'));
  });
});

describe('migração 030', () => {
  const sql = ler('migrations/030_coins.sql');
  const corpo = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');

  test('só acrescenta: tabela nova e coluna vazia, sem DROP, UPDATE ou DELETE', () => {
    assert.match(corpo, /CREATE TABLE IF NOT EXISTS coin_ledger/);
    assert.match(corpo, /user_id INTEGER NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
    assert.match(corpo, /UNIQUE \(user_id, source_key\)/);
    assert.match(corpo, /ADD COLUMN IF NOT EXISTS trail_shape TEXT/);
    assert.doesNotMatch(corpo.replace(/ON DELETE CASCADE/g, ''), /\b(DROP|UPDATE|DELETE|TRUNCATE)\b/i);
  });

  test('lock_timeout, schema_migrations e caminho de volta', () => {
    assert.match(corpo, /BEGIN;\s*SET LOCAL lock_timeout = '3s';/);
    assert.match(corpo, /VALUES \('030_coins'\)\s*ON CONFLICT \(version\) DO NOTHING;\s*COMMIT;/);
    assert.match(sql, /--\s+DROP TABLE IF EXISTS coin_ledger;/);
    assert.match(sql, /--\s+ALTER TABLE users DROP COLUMN IF EXISTS trail_shape;/);
    assert.match(sql, /--\s+DELETE FROM schema_migrations WHERE version = '030_coins';/);
  });
});

describe('migração 031', () => {
  const sql = ler('migrations/031_cantinho.sql');
  const corpo = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');

  test('só acrescenta: coluna vazia e regras mais largas; nenhuma linha muda', () => {
    assert.match(corpo, /ADD COLUMN IF NOT EXISTS cantinho_items TEXT\[\]/);
    assert.doesNotMatch(corpo, /NOT NULL|DEFAULT/);
    assert.doesNotMatch(corpo.replace(/DROP CONSTRAINT/g, ''), /\b(DROP|UPDATE|DELETE|TRUNCATE)\b/i);
    // Cada regra tirada volta na mesma transação, com o mesmo nome.
    const tiradas = [...corpo.matchAll(/DROP CONSTRAINT (\w+);/g)].map((m) => m[1]).sort();
    assert.deepEqual(tiradas, ['coin_ledger_check', 'coin_ledger_reason_check', 'users_trail_shape_check']);
    for (const nome of tiradas) assert.match(corpo, new RegExp(`ADD CONSTRAINT ${nome}\\s`));
  });

  test('lock_timeout, schema_migrations e caminho de volta', () => {
    assert.match(corpo, /BEGIN;\s*SET LOCAL lock_timeout = '3s';/);
    assert.match(corpo, /VALUES \('031_cantinho'\)\s*ON CONFLICT \(version\) DO NOTHING;\s*COMMIT;/);
    assert.match(sql, /--\s+BEGIN;\n--\s+SET LOCAL lock_timeout = '3s';/);
    assert.match(sql, /--\s+ALTER TABLE users DROP COLUMN IF EXISTS cantinho_items;/);
    assert.match(sql, /--\s+DELETE FROM schema_migrations WHERE version = '031_cantinho';/);
  });
});
