// ============================================
// NEXUS — Moedas (migrações 030 e 031; moedas e perfil, PR B, 22/12; cantinho, 23/12)
// GET  /api/coins          → { balance, in_use, shapes: [...], items: [...] }
// GET  /api/coins/ledger   → { entries: [...] } (Meus dados)
// POST /api/coins/buy      Body: { shape: "bolinha" | "folha" | "arco" | "costura" }
//                             ou { item: "caneca" | "vaso" | "gorro" | "cachecol" }
// POST /api/coins/use      Body: { shape: "padrao" | ... } ou { item, on: true | false }
//                             (sem «on» = pôr; on: false = tirar, grátis)
//
// Sempre a pessoa do token. Fora do portão 18+ (não passa pela Comunidade).
// Preços em lib/coins.js. Nada aqui aparece para outra pessoa.
// Sem a 030: 503 calmo (code coins_unavailable). Sem a 031, só itens e a
// costura dão 503 (code items_unavailable).
// ============================================

const express = require('express');
const { db } = require('../lib/db');
const auth = require('../middleware/auth');
const {
  PAID_SHAPES, SHAPE_KEYS, SHAPES_031, ITEM_BY_KEY, isMissingSchema, readBalance, readOwned, readInUse,
  readCantinho, placeItem, coinState, loadCoinState
} = require('../lib/coins');

const router = express.Router();

const OPEN_ERROR = 'Não deu para abrir agora.';
const BUY_ERROR = 'Não deu para trocar agora. Confira seu saldo e tente de novo.';
const INVALID_SHAPE = 'Escolha uma das formas da lista.';
const ALREADY_OWNED = 'Você já tem essa forma.';
const NOT_OWNED = 'Troque as pegadas por essa forma antes de usar.';
const INVALID_ITEM = 'Escolha um dos itens da lista.';
const ITEM_ALREADY_OWNED = 'Você já tem esse item.';
const ITEM_NOT_OWNED = 'Troque as pegadas por esse item antes de usar.';
const PLACE_FULL = {
  cabeca: 'Só cabe 1 item na cabeça. Tire o outro antes.',
  pescoco: 'Só cabe 1 item no pescoço. Tire o outro antes.',
  chao: 'Só cabem 2 itens no chão. Tire um antes.'
};
const NOT_READY = {
  status: 503,
  body: { error: 'Isso ainda não está disponível. Suas pegadas estão guardadas. Tente mais tarde.', code: 'items_unavailable' }
};
const SESSION_ENDED = { error: 'Sessão encerrada. Entre de novo.', code: 'session_ended' };
const LEDGER_MAX = 1000;

function missingText(n) {
  return n === 1 ? 'Falta 1 pegada.' : `Faltam ${n} pegadas.`;
}

function shapeFrom(body, { allowDefault }) {
  const shape = body && typeof body.shape === 'string' ? body.shape : null;
  if (!shape || !SHAPE_KEYS.has(shape)) return null;
  if (!allowDefault && !PAID_SHAPES.has(shape)) return null;
  return shape;
}

// { item } ou { item, on }. Junto com { shape } é recusado: um pedido, uma coisa.
function itemFrom(body) {
  if (Object.hasOwn(body, 'shape')) return null;
  return typeof body.item === 'string' && ITEM_BY_KEY.has(body.item) ? body.item : null;
}

function asksItem(body) {
  return Boolean(body) && typeof body === 'object' && Object.hasOwn(body, 'item');
}

router.get('/', auth, async (req, res) => {
  try {
    const state = await loadCoinState(db, req.user.userId);
    if (!state) return res.status(401).json(SESSION_ENDED);
    res.json(state);
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: OPEN_ERROR, code: 'coins_unavailable' });
    res.status(500).json({ error: OPEN_ERROR });
  }
});

// Meus dados: o que está guardado. Ganho = só a data; troca = a forma ou o item.
router.get('/ledger', auth, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT reason, source_key, amount, created_at
       FROM coin_ledger
       WHERE user_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [req.user.userId, LEDGER_MAX]
    );
    const entries = r.rows.map((row) => {
      const key = String(row.source_key || '');
      if (row.reason === 'item') {
        return { kind: 'item', item: key.replace(/^item:/, ''), amount: Number(row.amount), created_at: row.created_at };
      }
      return row.reason === 'forma'
        ? { kind: 'forma', shape: key.replace(/^forma:/, ''), amount: Number(row.amount), created_at: row.created_at }
        : { kind: 'dia', date: key.replace(/^dia:/, ''), amount: Number(row.amount), created_at: row.created_at };
    });
    res.json({ entries, max: LEDGER_MAX });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: OPEN_ERROR, code: 'coins_unavailable' });
    res.status(500).json({ error: OPEN_ERROR });
  }
});

// Troca com trava por pessoa: FOR UPDATE na linha de users antes de ler o
// saldo. Dois pedidos ao mesmo tempo esperam um pelo outro.
async function withPersonLock(userId, work) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const user = await readInUse(client, userId, { lock: true });
    if (!user.exists) {
      await client.query('ROLLBACK');
      return { status: 401, body: SESSION_ENDED };
    }
    const result = await work(client, user);
    await client.query(result.commit ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* já desfeita */ }
    throw err;
  } finally {
    client.release();
  }
}

// Pessoa já travada. kind: 'forma' ou 'item'. Devolve o saldo depois da troca
// em { balance } ou a recusa em { refused }.
async function spend(client, userId, kind, key, price, alreadyOwned) {
  const balance = await readBalance(client, userId);
  if (balance < price) {
    const missing = price - balance;
    return { refused: { status: 409, body: { error: missingText(missing), code: 'not_enough_coins', missing } } };
  }
  const ins = await client.query(
    `INSERT INTO coin_ledger (user_id, amount, reason, source_key)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, source_key) DO NOTHING
     RETURNING id`,
    [userId, -price, kind, `${kind}:${key}`]
  );
  if (!ins.rows.length) return { refused: { status: 409, body: { error: alreadyOwned, code: 'already_owned' } } };
  return { balance: balance - price };
}

async function buyShape(client, user, userId, shape) {
  const cantinho = await readCantinho(client, userId);
  if (!cantinho && SHAPES_031.has(shape)) return NOT_READY;
  const owned = await readOwned(client, userId);
  if (owned.has(shape)) return { status: 409, body: { error: ALREADY_OWNED, code: 'already_owned' } };
  const spent = await spend(client, userId, 'forma', shape, PAID_SHAPES.get(shape), ALREADY_OWNED);
  if (spent.refused) return spent.refused;
  owned.add(shape);
  return { commit: true, status: 200, body: coinState(spent.balance, owned, user.inUse, cantinho) };
}

// Trocar não põe o item no cantinho: pôr é outro pedido (como nas formas).
async function buyItem(client, user, userId, item) {
  const cantinho = await readCantinho(client, userId);
  if (!cantinho) return NOT_READY;
  if (cantinho.owned.has(item)) return { status: 409, body: { error: ITEM_ALREADY_OWNED, code: 'already_owned' } };
  const spent = await spend(client, userId, 'item', item, ITEM_BY_KEY.get(item).price, ITEM_ALREADY_OWNED);
  if (spent.refused) return spent.refused;
  cantinho.owned.add(item);
  return { commit: true, status: 200, body: coinState(spent.balance, await readOwned(client, userId), user.inUse, cantinho) };
}

async function useShape(client, userId, shape) {
  const cantinho = await readCantinho(client, userId);
  if (!cantinho && SHAPES_031.has(shape)) return NOT_READY;
  const owned = await readOwned(client, userId);
  if (!owned.has(shape)) return { status: 403, body: { error: NOT_OWNED, code: 'not_owned' } };
  await client.query(
    'UPDATE users SET trail_shape = $1, updated_at = NOW() WHERE id = $2',
    [shape === 'padrao' ? null : shape, userId]
  );
  const balance = await readBalance(client, userId);
  return { commit: true, status: 200, body: coinState(balance, owned, shape, cantinho) };
}

async function useItem(client, user, userId, item, on) {
  const cantinho = await readCantinho(client, userId);
  if (!cantinho) return NOT_READY;
  if (on && !cantinho.owned.has(item)) return { status: 403, body: { error: ITEM_NOT_OWNED, code: 'not_owned' } };
  const inUse = on ? placeItem(cantinho.inUse, item) : cantinho.inUse.filter((k) => k !== item);
  if (!inUse) {
    return { status: 409, body: { error: PLACE_FULL[ITEM_BY_KEY.get(item).place], code: 'place_full' } };
  }
  await client.query(
    'UPDATE users SET cantinho_items = $1, updated_at = NOW() WHERE id = $2',
    [inUse.length ? inUse : null, userId]
  );
  const balance = await readBalance(client, userId);
  const owned = await readOwned(client, userId);
  return { commit: true, status: 200, body: coinState(balance, owned, user.inUse, { owned: cantinho.owned, inUse }) };
}

async function answerLocked(res, userId, work) {
  try {
    const result = await withPersonLock(userId, work);
    res.status(result.status).json(result.body);
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: BUY_ERROR, code: 'coins_unavailable' });
    res.status(500).json({ error: BUY_ERROR });
  }
}

router.post('/buy', auth, async (req, res) => {
  const userId = req.user.userId;
  if (asksItem(req.body)) {
    const item = itemFrom(req.body);
    if (!item) return res.status(400).json({ error: INVALID_ITEM, code: 'invalid_item' });
    return answerLocked(res, userId, (client, user) => buyItem(client, user, userId, item));
  }
  const shape = shapeFrom(req.body, { allowDefault: false });
  if (!shape) return res.status(400).json({ error: INVALID_SHAPE, code: 'invalid_shape' });
  return answerLocked(res, userId, (client, user) => buyShape(client, user, userId, shape));
});

router.post('/use', auth, async (req, res) => {
  const userId = req.user.userId;
  if (asksItem(req.body)) {
    const item = itemFrom(req.body);
    const on = req.body.on === undefined ? true : req.body.on;
    if (!item || typeof on !== 'boolean') return res.status(400).json({ error: INVALID_ITEM, code: 'invalid_item' });
    return answerLocked(res, userId, (client, user) => useItem(client, user, userId, item, on));
  }
  const shape = shapeFrom(req.body, { allowDefault: true });
  if (!shape) return res.status(400).json({ error: INVALID_SHAPE, code: 'invalid_shape' });
  return answerLocked(res, userId, (client) => useShape(client, userId, shape));
});

module.exports = router;
module.exports.missingText = missingText;
