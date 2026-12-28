// ============================================
// NEXUS — Suspender conta (só a equipe; migração 034)
//
// POST   /api/users/admin/suspensions             { kind, id, rule }
//        kind: 'post' | 'comment' | 'community' | 'community_mission' (id do
//        conteúdo) | 'message_report' | 'person' (id da denúncia, como na fila).
//        rule: a regra quebrada, 1 a 4 (lib/moderation-decisions.js).
//        Só vale para item denunciado.
//        'person': fecha as denúncias daquela pessoa, que sai da fila. Com
//        { seen_reports }, 409 se chegou outra depois que a lista abriu.
//        O servidor acha quem escreveu. NÃO apaga o item: para «apagar e
//        suspender», suspenda primeiro e apague depois (apagado, não há autor).
// GET    /api/users/admin/suspensions             contas suspensas
// DELETE /api/users/admin/suspensions/:reference  reverte
//
// Nenhuma resposta leva nome, e-mail nem número de pessoa: só o código da
// suspensão (lib/suspension.js), que a pessoa suspensa também vê.
// Antes da 034 ou da 036 (ou da 035, para comunidade, maratona e pessoa): 503. Nada do pedido vai para log.
// ============================================

const express = require('express');
const { db } = require('../lib/db');
const auth = require('../middleware/auth');
const { ensureAdmin, isAdmin } = require('../lib/admin');
const { suspensionReference } = require('../lib/suspension');
const {
  RULE_REQUIRED, DECISIONS_UNAVAILABLE, parseRule, decisionsReady, teamTransaction, recordDecision, revertSuspension,
  recordPersonReviewed, OPEN_PERSON_REPORTS_SQL
} = require('../lib/moderation-decisions');

const router = express.Router();

const MSG = {
  invalid: 'Escolha um item da lista de denúncias.',
  notFound: 'Este item não está mais na lista de denúncias. Abra a lista de novo.',
  newReport: 'Chegou uma denúncia nova desta pessoa. Abra a lista de novo.',
  admin: 'A conta da equipe não pode ser suspensa.',
  referenceNotFound: 'Não há conta suspensa com este código. Abra a lista de novo.',
  unavailable: 'Suspender ainda não está disponível: falta aplicar a migração 034 ou a 035.',
  error: 'Não deu para concluir agora. Tente de novo daqui a pouco.'
};

// Quem escreveu, só se o item está na fila (a mesma regra das listas).
const queued = (table, reports, column) => `
  SELECT c.user_id AS author_id, c.id AS item_id, c.created_at AS item_date FROM ${table} c
  WHERE c.id = $1 AND (c.hidden_at IS NOT NULL OR EXISTS (
    SELECT 1 FROM ${reports} r
    WHERE r.${column} = c.id AND (c.restored_at IS NULL OR r.created_at > c.restored_at)))`;
// O mesmo para a fila da 035. Quem criou e apagou a conta: ninguém a suspender.
const queuedContent = (table, column) => `
  SELECT c.created_by AS author_id, c.id AS item_id, c.created_at AS item_date FROM ${table} c
  WHERE c.id = $1 AND (c.hidden_at IS NOT NULL OR EXISTS (
    SELECT 1 FROM content_reports r WHERE r.${column} = c.id AND r.resolved_at IS NULL))`;
const AUTHOR_SQL = {
  community: queuedContent('communities', 'community_id'),
  community_mission: queuedContent('community_missions', 'community_mission_id'),
  post: queued('community_posts', 'community_post_reports', 'post_id'),
  comment: queued('community_comments', 'community_comment_reports', 'comment_id'),
  person: 'SELECT reported_user_id AS author_id FROM content_reports WHERE id = $1 AND resolved_at IS NULL',
  message_report: `
    SELECT m.sender_id AS author_id, m.id AS item_id, m.created_at AS item_date FROM message_reports r
    JOIN messages m ON m.id = r.message_id WHERE r.id = $1`
};

function parseId(value) {
  const id = typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value) ? Number(value) : value;
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

function fail(res, err) {
  if (err && (err.code === '42703' || err.code === '42P01')) {
    return res.status(503).json({ error: MSG.unavailable, code: 'unavailable' });
  }
  return res.status(500).json({ error: MSG.error });
}

router.post('/', auth, async (req, res) => {
  if (!ensureAdmin(req, res)) return;
  const kind = req.body?.kind;
  if (!Object.hasOwn(AUTHOR_SQL, String(kind))) return res.status(400).json({ error: MSG.invalid, code: 'invalid_kind' });
  const id = parseId(req.body.id);
  if (!id) return res.status(404).json({ error: MSG.notFound });
  const rule = parseRule(req.body);
  if (!rule) return res.status(400).json(RULE_REQUIRED);
  try {
    const out = await teamTransaction(async (client) => {
      const refuse = (status, body) => ({ undo: true, status, body });
      const found = (await client.query(AUTHOR_SQL[kind], [id])).rows[0];
      const authorId = found?.author_id;
      if (authorId == null) return refuse(404, { error: MSG.notFound });
      if (isAdmin({ userId: Number(authorId) })) return refuse(403, { error: MSG.admin, code: 'admin_account' });
      // De novo na mesma conta: ficam a primeira data e a primeira decisão. Uma
      // gravação em curso com a linha da pessoa travada termina antes.
      const changed = await client.query(
        'UPDATE users SET suspended_at = NOW() WHERE id = $1 AND suspended_at IS NULL',
        [authorId]
      );
      const row = (await client.query('SELECT suspended_at FROM users WHERE id = $1', [authorId])).rows[0];
      if (!row) return refuse(404, { error: MSG.notFound });
      if (!await decisionsReady(client)) return refuse(503, DECISIONS_UNAVAILABLE);
      if (changed.rowCount === 1) {
        await recordDecision(client, {
          userId: authorId, measure: 'suspended', rule, fromReport: true,
          kind: { message_report: 'message', person: 'account' }[kind] || kind, itemId: found.item_id, itemDate: found.item_date
        });
      }
      if (kind === 'person') {
        // Fecha como o ignorar: com a denúncia aberta, denunciar de novo daria
        // «você já denunciou», e isso contaria que houve suspensão.
        const reports = (await client.query(OPEN_PERSON_REPORTS_SQL, [id])).rows.map((r) => r.id);
        const seen = req.body.seen_reports;
        if (Number.isInteger(seen) && reports.length > seen) return refuse(409, { error: MSG.newReport });
        await recordPersonReviewed(client, reports);
        await client.query('UPDATE content_reports SET resolved_at = NOW() WHERE id = ANY($1::int[])', [reports]);
      }
      return {
        status: 200,
        body: { suspended: true, already: changed.rowCount === 0, reference: suspensionReference(authorId), suspended_at: row.suspended_at }
      };
    });
    res.status(out.status).json(out.body);
  } catch (err) {
    fail(res, err);
  }
});

const suspendedRows = async () => (await db.query(
  'SELECT id, suspended_at FROM users WHERE suspended_at IS NOT NULL ORDER BY suspended_at DESC, id DESC'
)).rows;

router.get('/', auth, async (req, res) => {
  if (!ensureAdmin(req, res)) return;
  try {
    const rows = await suspendedRows();
    res.json({ suspensions: rows.map((r) => ({ reference: suspensionReference(r.id), suspended_at: r.suspended_at })) });
  } catch (err) {
    fail(res, err);
  }
});

router.delete('/:reference', auth, async (req, res) => {
  if (!ensureAdmin(req, res)) return;
  const wanted = req.params.reference.toUpperCase();
  try {
    const found = (await suspendedRows()).find((r) => suspensionReference(r.id) === wanted);
    const out = found && await teamTransaction(async (client) => {
      const done = await client.query(
        'UPDATE users SET suspended_at = NULL WHERE id = $1 AND suspended_at IS NOT NULL',
        [found.id]
      );
      if (done.rowCount !== 1) return { undo: true };
      if (await decisionsReady(client)) await revertSuspension(client, found.id);
      return {};
    });
    if (!out || out.undo) return res.status(404).json({ error: MSG.referenceNotFound });
    res.json({ reverted: true, reference: wanted });
  } catch (err) {
    fail(res, err);
  }
});

module.exports = router;
