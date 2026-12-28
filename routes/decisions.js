// ============================================
// NEXUS — O que foi decidido sobre a sua conta, e o resultado das suas denúncias
//
// GET /api/users/me/decisions?before=<id>
//     { decisions: [{ id, measure, item, rule, rule_text, with_post,
//       from_report, automatic, decided_at, reverted_at, reference? }],
//       next_before, contact }
// GET /api/users/me/report-results?before=<id>
//     { results: [{ id, kind, outcome, reported_at, decided_at }], next_before }
//
// Só as próprias. Conta suspensa e conta sem 18+ também abrem: é aqui que a
// pessoa entende o que houve. Da mais nova para a mais antiga, PAGE por vez.
//
// Conversa do Duo ou Rival: só a outra pessoa pode ter denunciado. Por isso a
// mensagem apagada vem com from_report vazio, e a suspensão que nasceu numa
// mensagem vem sem item. Quem denunciou não aparece em lugar nenhum.
// ============================================
const express = require('express');
const { db } = require('../lib/db');
const auth = require('../middleware/auth');
const { RULES } = require('../lib/moderation-decisions');
const { CONTACT_EMAIL, suspensionReference } = require('../lib/suspension');

const router = express.Router();
const PAGE = 20;
const MSG = {
  cursor: 'Não deu para carregar mais. Abra a lista de novo.',
  unavailable: 'Esta lista ainda não está disponível. Tente de novo mais tarde.',
  error: 'Não deu para abrir a lista agora. Tente de novo daqui a pouco.'
};

function publicDecision(row) {
  const message = row.item_kind === 'message';
  const suspended = row.measure === 'suspended';
  const hideItem = row.item_kind === 'account' || (message && suspended);
  return {
    id: row.id,
    measure: row.measure,
    item: hideItem ? null : { kind: row.item_kind, created_at: row.item_created_at },
    rule: row.rule,
    rule_text: row.rule == null ? null : RULES[row.rule],
    with_post: row.with_post,
    from_report: message && !suspended ? null : row.from_report,
    automatic: row.automatic,
    decided_at: row.decided_at,
    reverted_at: row.reverted_at,
    ...(suspended ? { reference: suspensionReference(row.user_id) } : {})
  };
}

function list(sql, key, toPublic, extra = {}) {
  return async (req, res) => {
    const { before } = req.query;
    if (before !== undefined && !(typeof before === 'string' && /^[1-9]\d{0,9}$/.test(before) && Number(before) <= 2147483647)) {
      return res.status(400).json({ error: MSG.cursor, code: 'invalid_cursor' });
    }
    try {
      const { rows } = await db.query(sql, [Number(req.user.userId), before ? Number(before) : null, PAGE + 1]);
      const page = rows.slice(0, PAGE);
      return res.json({
        [key]: page.map(toPublic),
        next_before: rows.length > PAGE ? page[PAGE - 1].id : null,
        ...extra
      });
    } catch (err) {
      if (err && (err.code === '42P01' || err.code === '42703')) {
        return res.status(503).json({ error: MSG.unavailable, code: 'unavailable' });
      }
      return res.status(500).json({ error: MSG.error });
    }
  };
}

router.get('/decisions', auth, list(
  `SELECT id, user_id, measure, item_kind, item_created_at, rule, with_post, from_report, automatic, decided_at, reverted_at
   FROM moderation_decisions
   WHERE user_id = $1 AND ($2::int IS NULL OR id < $2::int)
   ORDER BY id DESC LIMIT $3`,
  'decisions', publicDecision, { contact: CONTACT_EMAIL }
));

router.get('/report-results', auth, list(
  `SELECT id, item_kind AS kind, outcome, reported_at, decided_at
   FROM report_outcomes
   WHERE reporter_id = $1 AND ($2::int IS NULL OR id < $2::int)
   ORDER BY id DESC LIMIT $3`,
  'results', (row) => row
));

module.exports = router;
