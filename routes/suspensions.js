// ============================================
// NEXUS — Suspender conta (só a equipe; migração 034)
//
// POST   /api/users/admin/suspensions             { kind, id }
//        kind: 'post' | 'comment' | 'community' | 'community_mission' (id do
//        conteúdo) | 'message_report' | 'person' (id da denúncia, como na fila).
//        Só vale para item denunciado.
//        O servidor acha quem escreveu. NÃO apaga o item: para «apagar e
//        suspender», suspenda primeiro e apague depois (apagado, não há autor).
// GET    /api/users/admin/suspensions             contas suspensas
// DELETE /api/users/admin/suspensions/:reference  reverte
//
// Nenhuma resposta leva nome, e-mail nem número de pessoa: só o código da
// suspensão (lib/suspension.js), que a pessoa suspensa também vê.
// Antes da 034 (ou da 035, para comunidade, maratona e pessoa): 503. Nada do pedido vai para log.
// ============================================

const express = require('express');
const { db } = require('../lib/db');
const auth = require('../middleware/auth');
const { ensureAdmin, isAdmin } = require('../lib/admin');
const { suspensionReference } = require('../lib/suspension');

const router = express.Router();

const MSG = {
  invalid: 'Escolha um item da lista de denúncias.',
  notFound: 'Este item não está mais na lista de denúncias. Abra a lista de novo.',
  admin: 'A conta da equipe não pode ser suspensa.',
  referenceNotFound: 'Não há conta suspensa com este código. Abra a lista de novo.',
  unavailable: 'Suspender ainda não está disponível: falta aplicar a migração 034 ou a 035.',
  error: 'Não deu para concluir agora. Tente de novo daqui a pouco.'
};

// Quem escreveu, só se o item está na fila (a mesma regra das listas).
const queued = (table, reports, column) => `
  SELECT c.user_id AS author_id FROM ${table} c
  WHERE c.id = $1 AND (c.hidden_at IS NOT NULL OR EXISTS (
    SELECT 1 FROM ${reports} r
    WHERE r.${column} = c.id AND (c.restored_at IS NULL OR r.created_at > c.restored_at)))`;
// O mesmo para a fila da 035. Quem criou e apagou a conta: ninguém a suspender.
const queuedContent = (table, column) => `
  SELECT c.created_by AS author_id FROM ${table} c
  WHERE c.id = $1 AND (c.hidden_at IS NOT NULL OR EXISTS (
    SELECT 1 FROM content_reports r WHERE r.${column} = c.id AND r.resolved_at IS NULL))`;
const AUTHOR_SQL = {
  community: queuedContent('communities', 'community_id'),
  community_mission: queuedContent('community_missions', 'community_mission_id'),
  post: queued('community_posts', 'community_post_reports', 'post_id'),
  comment: queued('community_comments', 'community_comment_reports', 'comment_id'),
  person: 'SELECT reported_user_id AS author_id FROM content_reports WHERE id = $1 AND resolved_at IS NULL',
  message_report: `
    SELECT m.sender_id AS author_id FROM message_reports r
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
  try {
    const authorId = (await db.query(AUTHOR_SQL[kind], [id])).rows[0]?.author_id;
    if (authorId == null) return res.status(404).json({ error: MSG.notFound });
    if (isAdmin({ userId: Number(authorId) })) return res.status(403).json({ error: MSG.admin, code: 'admin_account' });
    // De novo na mesma conta: fica a primeira data. Uma gravação em curso com
    // a linha da pessoa travada termina antes.
    const changed = await db.query(
      'UPDATE users SET suspended_at = NOW() WHERE id = $1 AND suspended_at IS NULL',
      [authorId]
    );
    const row = (await db.query('SELECT suspended_at FROM users WHERE id = $1', [authorId])).rows[0];
    if (!row) return res.status(404).json({ error: MSG.notFound });
    res.json({
      suspended: true,
      already: changed.rowCount === 0,
      reference: suspensionReference(authorId),
      suspended_at: row.suspended_at
    });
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
    const done = found && await db.query(
      'UPDATE users SET suspended_at = NULL WHERE id = $1 AND suspended_at IS NOT NULL',
      [found.id]
    );
    if (!done || done.rowCount !== 1) return res.status(404).json({ error: MSG.referenceNotFound });
    res.json({ reverted: true, reference: wanted });
  } catch (err) {
    fail(res, err);
  }
});

module.exports = router;
