// ============================================
// NEXUS — Moedas (migração 030; moedas e perfil, PR B)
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
// ============================================

const SHAPES = Object.freeze([
  Object.freeze({ key: 'padrao', price: 0 }),
  Object.freeze({ key: 'bolinha', price: 7 }),
  Object.freeze({ key: 'folha', price: 14 }),
  Object.freeze({ key: 'arco', price: 21 })
]);
const PAID_SHAPES = new Map(SHAPES.filter((s) => s.price > 0).map((s) => [s.key, s.price]));
const SHAPE_KEYS = new Set(SHAPES.map((s) => s.key));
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

function coinState(balance, owned, inUse) {
  return {
    balance,
    in_use: inUse,
    shapes: SHAPES.map((s) => ({
      key: s.key,
      price: s.price,
      owned: owned.has(s.key),
      in_use: s.key === inUse,
      missing: owned.has(s.key) ? 0 : Math.max(0, s.price - balance)
    }))
  };
}

async function loadCoinState(executor, userId) {
  const user = await readInUse(executor, userId);
  if (!user.exists) return null;
  const [balance, owned] = [await readBalance(executor, userId), await readOwned(executor, userId)];
  return coinState(balance, owned, user.inUse);
}

module.exports = {
  SHAPES,
  PAID_SHAPES,
  PERMISSION_WARNING,
  SHAPE_KEYS,
  validDateKey,
  previousDateKey,
  isMissingSchema,
  awardDayCoin,
  readBalance,
  readOwned,
  readInUse,
  coinState,
  loadCoinState
};
