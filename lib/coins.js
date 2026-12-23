// ============================================
// NEXUS — Moedas (migrações 030 e 031; moedas e perfil, PR B; cantinho)
//
// Ganho: 1 moeda por pessoa por data com registro (check-in, dia difícil,
// «ontem», «passei do limite»), mesmo com várias missões. A chave é só a
// data (dia:AAAA-MM-DD), no fuso do próprio registro: o saldo nunca diz
// se a pessoa passou do limite. Entra na mesma transação do registro, num
// SAVEPOINT: sem a tabela (42P01) ou sem permissão (42501), o registro
// segue como hoje, sem moeda. Repetir,
// editar ou apagar um registro não paga de novo nem tira moeda.
// Sem crédito por dias antigos: só o registro feito agora paga.
//
// Troca: preços aqui no servidor. Trava por pessoa (FOR UPDATE na linha de
// users), saldo nunca negativo, forma nunca comprada duas vezes (UNIQUE).
// Nada disso aparece para outras pessoas nem em ranking.
//
// Cantinho do urso (031): itens trocados do mesmo jeito. No máximo 1 na
// cabeça, 1 no pescoço e 2 no chão; pôr e tirar é grátis. Sem a 031, moedas e formas
// seguem como antes: a lista de itens sai vazia e a costura não aparece.
// Peça nova só entra em ITEMS com a aprovação do dono do projeto. Peça que
// já foi publicada nunca sai nem muda de key: quem trocou moedas por ela a
// perderia. A lista em test/coins.test.js guarda essa regra.
// A soma de PLACE_LIMITS não passa de 8 (o CHECK da 031).
// ============================================

const SHAPES = Object.freeze([
  Object.freeze({ key: 'padrao', price: 0 }),
  Object.freeze({ key: 'bolinha', price: 7 }),
  Object.freeze({ key: 'folha', price: 14 }),
  Object.freeze({ key: 'arco', price: 21 }),
  Object.freeze({ key: 'costura', price: 9 })
]);
const PAID_SHAPES = new Map(SHAPES.filter((s) => s.price > 0).map((s) => [s.key, s.price]));
const SHAPE_KEYS = new Set(SHAPES.map((s) => s.key));
// Formas que o banco só aceita depois da 031.
const SHAPES_031 = new Set(['costura']);
const ITEMS = Object.freeze([
  Object.freeze({ key: 'caneca', price: 4, place: 'chao' }),
  Object.freeze({ key: 'vaso', price: 8, place: 'chao' }),
  Object.freeze({ key: 'gorro', price: 14, place: 'cabeca' }),
  Object.freeze({ key: 'cachecol', price: 12, place: 'pescoco' })
]);
const ITEM_BY_KEY = new Map(ITEMS.map((i) => [i.key, i]));
const PLACE_LIMITS = Object.freeze({ cabeca: 1, pescoco: 1, chao: 2 });
const MISSING_SCHEMA = new Set(['42P01', '42703']);

const PERMISSION_WARNING =
  'Moedas: sem permissão em coin_ledger (42501). Registro do dia salvo sem moeda. Reaplique scripts/sql/papel-do-app.sql.';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function validDateKey(value) {
  const m = typeof value === 'string' ? DATE_RE.exec(value) : null;
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === value ? value : null;
}

// Data anterior no calendário (para o «ontem»), sem relógio nem fuso.
function previousDateKey(value) {
  const ok = validDateKey(value);
  if (!ok) return null;
  const [y, mo, d] = ok.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d - 1)).toISOString().slice(0, 10);
}

function isMissingSchema(err) {
  return Boolean(err && MISSING_SCHEMA.has(err.code));
}

// Dentro da transação do registro. Devolve 1 (ganhou) ou 0 (já tinha a
// moeda desta data, data inválida ou tabela ausente). Outro erro sobe e
// derruba o registro inteiro (mesma transação).
async function awardDayCoin(client, userId, dateKey) {
  const day = validDateKey(dateKey);
  if (!day) return 0;
  await client.query('SAVEPOINT moeda_do_dia');
  try {
    const r = await client.query(
      `INSERT INTO coin_ledger (user_id, amount, reason, source_key)
       VALUES ($1, 1, 'dia', $2)
       ON CONFLICT (user_id, source_key) DO NOTHING
       RETURNING id`,
      [userId, 'dia:' + day]
    );
    await client.query('RELEASE SAVEPOINT moeda_do_dia');
    return r.rows.length > 0 ? 1 : 0;
  } catch (err) {
    // 42P01: 030 não aplicada. 42501: aplicada sem a permissão do nexus_app
    // (faltou reaplicar scripts/sql/papel-do-app.sql). Nos dois, o registro
    // do dia segue sem moeda. No 42501 fica um aviso no log, só com o código.
    if (err && (err.code === '42P01' || err.code === '42501')) {
      await client.query('ROLLBACK TO SAVEPOINT moeda_do_dia');
      if (err.code === '42501') console.warn(PERMISSION_WARNING);
      return 0;
    }
    throw err;
  }
}

async function readBalance(executor, userId) {
  const r = await executor.query(
    'SELECT COALESCE(SUM(amount), 0)::int AS balance FROM coin_ledger WHERE user_id = $1',
    [userId]
  );
  return Number(r.rows[0] && r.rows[0].balance) || 0;
}

async function readOwned(executor, userId) {
  const r = await executor.query(
    `SELECT source_key FROM coin_ledger WHERE user_id = $1 AND reason = 'forma'`,
    [userId]
  );
  const owned = new Set(['padrao']);
  for (const row of r.rows) {
    const key = String(row.source_key || '').replace(/^forma:/, '');
    if (PAID_SHAPES.has(key)) owned.add(key);
  }
  return owned;
}

async function readInUse(executor, userId, { lock = false } = {}) {
  const r = await executor.query(
    `SELECT trail_shape FROM users WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [userId]
  );
  if (!r.rows[0]) return { exists: false, inUse: 'padrao' };
  const shape = r.rows[0].trail_shape;
  return { exists: true, inUse: PAID_SHAPES.has(shape) ? shape : 'padrao' };
}

async function readOwnedItems(executor, userId) {
  const r = await executor.query(
    `SELECT source_key FROM coin_ledger WHERE user_id = $1 AND reason = 'item'`,
    [userId]
  );
  const owned = new Set();
  for (const row of r.rows) {
    const key = String(row.source_key || '').replace(/^item:/, '');
    if (ITEM_BY_KEY.has(key)) owned.add(key);
  }
  return owned;
}

// O cantinho de agora, lido à parte e sem citar a coluna: sem a 031 a
// consulta não falha (nem derruba a transação) e devolve null.
async function readCantinho(executor, userId) {
  const r = await executor.query(
    `SELECT to_jsonb(u) ? 'cantinho_items' AS ready, to_jsonb(u) -> 'cantinho_items' AS items
     FROM users u WHERE u.id = $1`,
    [userId]
  );
  const row = r.rows[0];
  if (!row || row.ready !== true) return null;
  const owned = await readOwnedItems(executor, userId);
  const inUse = [];
  for (const key of Array.isArray(row.items) ? row.items : []) {
    if (owned.has(key) && !inUse.includes(key)) inUse.push(key);
  }
  return { owned, inUse };
}

// Põe um item na lista em uso. Repetir não duplica. Devolve null se o lugar
// (cabeça, pescoço ou chão) já está cheio: a pessoa tira um antes, nada sai sozinho.
function placeItem(inUse, key, catalog = ITEM_BY_KEY) {
  if (inUse.includes(key)) return [...inUse];
  const place = catalog.get(key).place;
  const taken = inUse.filter((k) => catalog.get(k).place === place).length;
  return taken >= PLACE_LIMITS[place] ? null : [...inUse, key];
}

// cantinho = null: sem a 031 (sem itens e sem a costura).
function coinState(balance, owned, inUse, cantinho = null) {
  const entry = (thing, has, using) => ({
    ...thing,
    owned: has,
    in_use: using,
    missing: has ? 0 : Math.max(0, thing.price - balance)
  });
  return {
    balance,
    in_use: inUse,
    shapes: SHAPES
      .filter((s) => cantinho || !SHAPES_031.has(s.key))
      .map((s) => entry(s, owned.has(s.key), s.key === inUse)),
    items: cantinho
      ? ITEMS.map((i) => entry(i, cantinho.owned.has(i.key), cantinho.inUse.includes(i.key)))
      : []
  };
}

async function loadCoinState(executor, userId) {
  const user = await readInUse(executor, userId);
  if (!user.exists) return null;
  const balance = await readBalance(executor, userId);
  const owned = await readOwned(executor, userId);
  return coinState(balance, owned, user.inUse, await readCantinho(executor, userId));
}

module.exports = {
  SHAPES,
  PAID_SHAPES,
  PERMISSION_WARNING,
  SHAPE_KEYS,
  SHAPES_031,
  ITEMS,
  ITEM_BY_KEY,
  PLACE_LIMITS,
  validDateKey,
  previousDateKey,
  isMissingSchema,
  awardDayCoin,
  readBalance,
  readOwned,
  readInUse,
  readCantinho,
  placeItem,
  coinState,
  loadCoinState
};
