// ============================================
// NEXUS — Moedas (migração 030; moedas e perfil, PR B, 22/12)
// GET  /api/coins          → { balance, in_use, shapes: [...] }
// GET  /api/coins/ledger   → { entries: [...] } (Meus dados)
// POST /api/coins/buy      Body: { shape: "bolinha" | "folha" | "arco" }
// POST /api/coins/use      Body: { shape: "padrao" | "bolinha" | "folha" | "arco" }
//
// Sempre a pessoa do token. Fora do portão 18+ (não passa pela Comunidade).
// Preços em lib/coins.js. Nada aqui aparece para outra pessoa.
// Sem a 030: 503 calmo (code coins_unavailable).
// ============================================

const express = require('express');
const { db } = require('../lib/db');
const auth = require('../middleware/auth');
const {
  PAID_SHAPES, SHAPE_KEYS, isMissingSchema, readBalance, readOwned, readInUse, coinState, loadCoinState
} = require('../lib/coins');

const router = express.Router();

const OPEN_ERROR = 'Não deu para abrir agora.';
const BUY_ERROR = 'Não deu para trocar agora. Confira seu saldo e tente de novo.';
const INVALID_SHAPE = 'Escolha uma das formas da lista.';
const ALREADY_OWNED = 'Você já tem essa forma.';
const NOT_OWNED = 'Troque as moedas por essa forma antes de usar.';
const SESSION_ENDED = { error: 'Sessão encerrada. Entre de novo.', code: 'session_ended' };
const LEDGER_MAX = 1000;

function missingText(n) {
  return n === 1 ? 'Falta 1 moeda.' : `Faltam ${n} moedas.`;
}

function shapeFrom(body, { allowDefault }) {
  const shape = body && typeof body.shape === 'string' ? body.shape : null;
  if (!shape || !SHAPE_KEYS.has(shape)) return null;
  if (!allowDefault && !PAID_SHAPES.has(shape)) return null;
  return shape;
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

// Meus dados: o que está guardado. Ganho = só a data; troca = a forma.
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

router.post('/buy', auth, async (req, res) => {
  const shape = shapeFrom(req.body, { allowDefault: false });
  if (!shape) return res.status(400).json({ error: INVALID_SHAPE, code: 'invalid_shape' });
  const price = PAID_SHAPES.get(shape);
  const userId = req.user.userId;
  try {
    const result = await withPersonLock(userId, async (client, user) => {
      const owned = await readOwned(client, userId);
      if (owned.has(shape)) {
        return { status: 409, body: { error: ALREADY_OWNED, code: 'already_owned' } };
      }
      const balance = await readBalance(client, userId);
      if (balance < price) {
        const missing = price - balance;
        return { status: 409, body: { error: missingText(missing), code: 'not_enough_coins', missing } };
      }
      const ins = await client.query(
        `INSERT INTO coin_ledger (user_id, amount, reason, source_key)
         VALUES ($1, $2, 'forma', $3)
         ON CONFLICT (user_id, source_key) DO NOTHING
         RETURNING id`,
        [userId, -price, 'forma:' + shape]
      );
      if (!ins.rows.length) return { status: 409, body: { error: ALREADY_OWNED, code: 'already_owned' } };
      owned.add(shape);
      return { commit: true, status: 200, body: coinState(balance - price, owned, user.inUse) };
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: BUY_ERROR, code: 'coins_unavailable' });
    res.status(500).json({ error: BUY_ERROR });
  }
});

router.post('/use', auth, async (req, res) => {
  const shape = shapeFrom(req.body, { allowDefault: true });
  if (!shape) return res.status(400).json({ error: INVALID_SHAPE, code: 'invalid_shape' });
  const userId = req.user.userId;
  try {
    const result = await withPersonLock(userId, async (client) => {
      const owned = await readOwned(client, userId);
      if (!owned.has(shape)) return { status: 403, body: { error: NOT_OWNED, code: 'not_owned' } };
      await client.query(
        'UPDATE users SET trail_shape = $1, updated_at = NOW() WHERE id = $2',
        [shape === 'padrao' ? null : shape, userId]
      );
      const balance = await readBalance(client, userId);
      return { commit: true, status: 200, body: coinState(balance, owned, shape) };
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: BUY_ERROR, code: 'coins_unavailable' });
    res.status(500).json({ error: BUY_ERROR });
  }
});

module.exports = router;
module.exports.missingText = missingText;
