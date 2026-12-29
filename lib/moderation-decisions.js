// ============================================
// NEXUS — Motivo das decisões e resultado das denúncias (migração 036)
//
// Toda medida grava, na MESMA transação, o que foi feito e qual das 4 regras:
// se uma falha, as duas falham. A equipe escolhe a regra; no automático ela sai
// do motivo da denúncia. Nunca o texto, um nome nem quem denunciou.
//
// Quem denunciou fica sabendo só «removed» ou «kept», gravado antes de a
// denúncia sumir. Suspensão nunca vira resultado. Denúncia de PESSOA dá sempre
// «reviewed» (analisada), igual ao suspender e ao ignorar: as duas ações fecham
// as denúncias, e a lista mostra só o dia.
// «kept» não é gravado se quem escreveu bloqueou quem denunciou: para esta o
// item já sumiu, e saber que ele existe revelaria o bloqueio.
// LIMITE CONHECIDO: quem tem uma segunda conta, não bloqueada, pode abrir o item
// por ela e confirmar o bloqueio. Já era assim sem esta lista; não se evita aqui.
//
// Quem chama grava ANTES de mudar o item ou as denúncias, com o item travado.
// ============================================
const { db } = require('./db');
const { ACCOUNT_DELETION_LOCK_SQL, ACCOUNT_DELETION_TIMEOUT_SQL } = require('./account-deletion');
const { noticeDecisionsAfterResponse } = require('./decision-notice');

// Palavra por palavra as regras 1 a 4 dos Termos (beta-5, seção 6) e da tela
// «Regras do Nexus» do site. Mudou lá, muda aqui (e no teste que prende o texto).
const RULES = {
  1: 'Trate as pessoas com respeito.',
  2: 'É proibido ofender, ameaçar, perseguir, discriminar ou expor alguém.',
  3: 'É proibido conteúdo sexual, violento ou ilegal, spam e golpe.',
  4: 'É proibido incentivar alguém a se machucar, a ficar sem comer ou a correr outro risco à saúde.'
};
const RULE_BY_REASON = { perigoso: 4, ofensa: 2, improprio: 3, spam: 3, outro: 1 };

const RULE_REQUIRED = { error: 'Escolha qual das 4 regras foi quebrada.', code: 'rule_required' };
const DECISIONS_UNAVAILABLE = { error: 'Esta ação ainda não está disponível: falta aplicar a migração 036.', code: 'unavailable' };

// Lista fechada: só o número, de 1 a 4. Texto junto é ignorado.
const parseRule = (body) => (Number.isInteger(body?.rule) && Object.hasOwn(RULES, body.rule) ? body.rule : null);

async function decisionsReady(client) {
  const result = await client.query("SELECT to_regclass('moderation_decisions') IS NOT NULL AS ready");
  return result.rows[0]?.ready === true;
}

// Transação da equipe. A trava da exclusão de conta vem primeiro: excluir mexe
// nas mesmas linhas, e um resultado gravado no meio ficaria sem dono.
// fn devolve a resposta; { undo: true } desfaz.
async function teamTransaction(fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(ACCOUNT_DELETION_TIMEOUT_SQL);
    await client.query(ACCOUNT_DELETION_LOCK_SQL);
    const out = await fn(client);
    await client.query(out.undo ? 'ROLLBACK' : 'COMMIT');
    // Com decisão nova, a pessoa recebe um e-mail; sem nenhuma, não faz nada.
    if (!out.undo) noticeDecisionsAfterResponse();
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    throw err;
  } finally {
    client.release();
  }
}

// Sem dono (quem criou apagou a conta): não há a quem explicar.
// Uma decisão antiga ainda aberta (desfeita por um servidor sem este código)
// se fecha aqui.
async function recordDecision(client, { userId, measure, kind, itemId = null, itemDate = null, rule, fromReport, automatic = false }) {
  if (userId == null) return;
  if (measure === 'suspended') await revertSuspension(client, userId);
  if (measure === 'hidden') await revertHide(client, kind, itemId);
  await client.query(
    `INSERT INTO moderation_decisions (user_id, measure, item_kind, item_id, item_created_at, rule, from_report, automatic)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [userId, measure, kind, itemId, itemDate, rule, fromReport, automatic]
  );
}

// «Desfeito». O que foi apagado não volta: nunca se reverte.
const revertHide = (client, kind, itemId) => client.query(
  `UPDATE moderation_decisions SET reverted_at = NOW()
   WHERE measure = 'hidden' AND item_kind = $1 AND item_id = $2 AND reverted_at IS NULL`,
  [kind, itemId]
);
const revertSuspension = (client, userId) => client.query(
  `UPDATE moderation_decisions SET reverted_at = NOW()
   WHERE measure = 'suspended' AND user_id = $1 AND reverted_at IS NULL`,
  [userId]
);

// A equipe esconde: item visível, decisão nova. Já escondido pelo automático, a
// regra escolhida pela equipe passa a valer na mesma decisão, que deixa de ser
// automática. Já escondido pela equipe: fica a primeira.
async function recordTeamHide(client, decision, alreadyHidden) {
  if (alreadyHidden) {
    const open = await client.query(
      `UPDATE moderation_decisions SET automatic = FALSE, rule = CASE WHEN automatic THEN $3::smallint ELSE rule END
       WHERE measure = 'hidden' AND item_kind = $1 AND item_id = $2 AND reverted_at IS NULL`,
      [decision.kind, decision.itemId, decision.rule]
    );
    if (open.rowCount) return;
  }
  await recordDecision(client, { ...decision, measure: 'hidden' });
}

// Escondido sozinho pelas denúncias. Sem a 036, esconder continua: proteger
// quem lê vem antes. Qualquer outro erro desfaz a denúncia inteira.
// Quem chama avisa a pessoa depois do COMMIT (noticeDecisionsAfterResponse).
async function recordAutomaticHide(client, { userId, kind, itemId, itemDate, reason }) {
  if (!await decisionsReady(client)) return;
  await recordDecision(client, {
    userId, measure: 'hidden', kind, itemId, itemDate,
    rule: RULE_BY_REASON[reason], fromReport: true, automatic: true
  });
}

// Post apagado leva os comentários: cada pessoa vê «saiu junto com o post».
async function recordCommentsWithPost(client, postId) {
  await client.query(
    `INSERT INTO moderation_decisions (user_id, measure, item_kind, item_id, item_created_at, with_post, from_report, automatic)
     SELECT user_id, 'deleted', 'comment', id, created_at, TRUE, FALSE, FALSE
     FROM community_comments WHERE post_id = $1 ORDER BY id`,
    [postId]
  );
}

// Onde estão as denúncias de cada tipo, quais ainda estão abertas e de quem é o
// bloqueio que faz o item sumir para quem denunciou.
const sinceRestore = '(i.restored_at IS NULL OR r.created_at > i.restored_at)';
const REPORTS = {
  post: { reports: 'community_post_reports', column: 'post_id', items: 'community_posts', open: sinceRestore, owners: 'i.user_id' },
  comment: {
    reports: 'community_comment_reports', column: 'comment_id', items: 'community_comments', open: sinceRestore,
    owners: 'i.user_id, (SELECT p.user_id FROM community_posts p WHERE p.id = i.post_id)'
  },
  message: { reports: 'message_reports', column: 'message_id', items: 'messages', open: 'TRUE', owners: 'i.sender_id' },
  community: { reports: 'content_reports', column: 'community_id', items: 'communities', open: 'r.resolved_at IS NULL', owners: 'i.created_by' },
  community_mission: {
    reports: 'content_reports', column: 'community_mission_id', items: 'community_missions', open: 'r.resolved_at IS NULL',
    owners: 'i.created_by, (SELECT c.created_by FROM communities c WHERE c.id = i.community_id)'
  }
};

// by: { itemId } (todas as abertas do item), { postId } (as dos comentários de
// um post) ou { reportId } (uma só).
async function recordOutcomes(client, kind, outcome, { itemId, postId, reportId }) {
  const { reports, column, items, open, owners } = REPORTS[kind];
  const [where, value] = reportId != null ? ['r.id = $1', reportId]
    : postId != null ? ['i.post_id = $1', postId] : ['i.id = $1', itemId];
  await client.query(
    `INSERT INTO report_outcomes (reporter_id, item_kind, report_id, outcome, reported_at)
     SELECT r.reporter_id, '${kind}', r.id, $2::varchar, r.created_at
     FROM ${reports} r JOIN ${items} i ON i.id = r.${column}
     WHERE ${where} AND ${open}
       AND ($2::varchar = 'removed' OR NOT EXISTS (
         SELECT 1 FROM user_blocks b WHERE b.blocked_id = r.reporter_id AND b.blocker_id IN (${owners})))
     ORDER BY r.id
     ON CONFLICT (item_kind, report_id) DO UPDATE
       SET outcome = EXCLUDED.outcome, decided_at = NOW()
       WHERE report_outcomes.outcome <> EXCLUDED.outcome`,
    [value, outcome]
  );
}

// Denúncia de pessoa: sempre o mesmo, com ou sem bloqueio. Nunca muda depois.
async function recordPersonReviewed(client, reportIds) {
  await client.query(
    `INSERT INTO report_outcomes (reporter_id, item_kind, report_id, outcome, reported_at)
     SELECT reporter_id, 'user', id, 'reviewed', created_at FROM content_reports WHERE id = ANY($1::int[]) ORDER BY id
     ON CONFLICT (item_kind, report_id) DO NOTHING`,
    [reportIds]
  );
}

// As denúncias abertas da mesma pessoa que a denúncia $1.
const OPEN_PERSON_REPORTS_SQL = `
  SELECT id FROM content_reports
  WHERE resolved_at IS NULL AND reported_user_id = (
    SELECT reported_user_id FROM content_reports WHERE id = $1 AND resolved_at IS NULL)`;

module.exports = {
  OPEN_PERSON_REPORTS_SQL, recordTeamHide, recordPersonReviewed,
  RULES, RULE_BY_REASON, RULE_REQUIRED, DECISIONS_UNAVAILABLE, parseRule, decisionsReady, teamTransaction,
  recordDecision, revertHide, revertSuspension, recordAutomaticHide, recordCommentsWithPost, recordOutcomes
};
