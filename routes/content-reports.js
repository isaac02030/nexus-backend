// ============================================
// NEXUS — Denunciar maratona, comunidade criada e pessoa (migração 035)
//
// POST /api/content-reports                       { kind, id, reason, details? }
//      kind: 'community' | 'community_mission'
//      kind: 'person' + { from, id, community? }: a pessoa se acha pelo lugar
//      em que apareceu (lib/reported-person.js), nunca por um número dela
// POST /api/content-reports/block                 { from, id, community? }
// GET  /api/content-reports/admin                 fila da equipe
// POST /api/content-reports/admin/:kind/:id/hide     { rule } esconde; rule: a
//      regra quebrada, 1 a 4 (lib/moderation-decisions.js)
// POST /api/content-reports/admin/:kind/:id/restore  volta a aparecer; se está
//      visível, ignora as denúncias. { seen_reports } como na fila de posts.
//
// Mesmas regras dos posts (lib/post-reports.js): os mesmos motivos, crise na
// observação não é guardada, 1 denúncia por pessoa por item, esconde com 3
// pessoas que participam da área ou com 1 «perigoso» dentro da cota. A mais:
// no máximo REPORTS_PER_DAY por pessoa em 24 horas.
// Conta suspensa: a denúncia só entra na fila. Depois que a equipe restaura ou
// ignora, um «perigoso» não basta mais: só 3 denúncias novas de contas diferentes.
// Não se denuncia o que é do Nexus nem o que a própria pessoa criou.
// Pessoa NUNCA se esconde nem se suspende sozinha: só a equipe decide. Na fila
// ela é o nome público e o número da denúncia mais antiga; só tem «restore»
// (ignorar) e suspender; as duas fecham as denúncias e dão «reviewed» a quem
// denunciou. Depois disso, a mesma conta pode denunciar a
// mesma pessoa de novo. A denúncia guarda de onde a pessoa foi vista, e a fila
// lê na hora o texto do post ou comentário de origem, ou o nome da comunidade ou
// maratona, se ainda existe.
//
// A fila mostra o texto denunciado, os motivos e as observações. Nunca quem
// criou nem quem denunciou. Suspender a partir do item: routes/suspensions.js.
// Escondida: lib/hidden-content.js. Antes da 035: 503.
//
// Ordem das travas: pessoa que denuncia -> item -> denúncias. Excluir conta
// (lib/account-deletion.js) segue a mesma ordem. NO KEY UPDATE: não segura quem
// só grava uma linha apontando para a pessoa ou para o item.
// ============================================
const express = require('express');
const { db } = require('../lib/db');
const auth = require('../middleware/auth');
const { ensureAdmin } = require('../lib/admin');
const { makeAdultGate } = require('../lib/adult-gate');
const { classifyNote } = require('../lib/crisis-filter');
const { NOTE_MAX_CHARS, noteLength, tooLongToFilter } = require('../lib/note-limit');
const { URGENT_REASON, FAST_TRACK_PER_DAY, isValidReason, shouldHide, pickHiddenReason } = require('../lib/post-reports');
const { countingReportRows, reporterParticipates } = require('../lib/community-participation');
const { isOfficial } = require('../lib/hidden-content');
const {
  RULE_REQUIRED, DECISIONS_UNAVAILABLE, parseRule, decisionsReady, teamTransaction,
  revertHide, recordAutomaticHide, recordOutcomes, recordTeamHide, recordPersonReviewed, OPEN_PERSON_REPORTS_SQL
} = require('../lib/moderation-decisions');
const { resolvePerson } = require('../lib/reported-person');
const { blockAuthor, blockFailed } = require('../lib/community-blocks');
const { noticeReportAfterResponse } = require('../lib/report-notice');
const { noticeDecisionsAfterResponse } = require('../lib/decision-notice');

const router = express.Router();
const REPORTS_PER_DAY = 10;

// Textos: os três primeiros e os da observação já existem nas denúncias de
// posts. Os outros são PROPOSTA, para o sim do dono do projeto.
const MSG = {
  done: 'Obrigado. Sua denúncia foi registrada.',
  crisisSaved: 'Sua denúncia foi registrada, sem o texto que você escreveu. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.',
  crisisNotSent: 'Sua denúncia não foi enviada. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.',
  reason: 'Escolha um dos motivos da lista e envie de novo.',
  notText: 'O comentário precisa ser um texto. Escreva de novo e envie.',
  tooLong: `O comentário passou de ${NOTE_MAX_CHARS} caracteres. Encurte um pouco e envie de novo.`,
  unavailable: 'A denúncia ainda não está disponível. Tente de novo mais tarde.',
  error: 'Não deu para enviar a denúncia agora. Tente de novo daqui a pouco.',
  kind: 'Abra a página de novo e escolha o que você quer denunciar.',
  notFound: 'Não encontramos o que você quer denunciar. Pode ter sido removido.',
  own: 'Você não pode denunciar o que você mesmo criou.',
  official: 'Isto é do próprio Nexus. Se algo está errado, conte para a gente em Ajustes, Opinião.',
  officialBlock: 'Isto é do próprio Nexus. Não há quem bloquear.',
  ownPerson: 'Você não pode denunciar a si mesmo.',
  duplicate: 'Você já denunciou isto. Uma denúncia por pessoa já basta, obrigado.',
  limit: `Você já enviou ${REPORTS_PER_DAY} denúncias nas últimas 24 horas. Tente de novo mais tarde.`,
  modUnavailable: 'Esta fila ainda não está disponível: falta aplicar a migração 035.',
  modNotFound: 'Este item não existe mais. Abra a lista de novo.',
  modNothing: 'Este item não tem denúncia para conferir, ou chegou uma nova. Abra a lista de novo.',
  modError: 'Não deu para concluir agora. Tente de novo daqui a pouco.'
};

// Tabela e coluna são nomes fixos daqui, nunca do pedido.
const KINDS = {
  community: {
    table: 'communities',
    column: 'community_id',
    // Área: quem denuncia precisa participar dela para esconder sozinho.
    find: `SELECT c.id, c.created_by, c.created_at, c.is_default, c.hidden_at, c.restored_at, to_jsonb(c) ->> 'area' AS area
           FROM communities c WHERE c.id = $1 FOR NO KEY UPDATE OF c`,
    fields: 't.name, t.slug, t.category, t.description, t.icon',
    join: ''
  },
  community_mission: {
    table: 'community_missions',
    column: 'community_mission_id',
    find: `SELECT cm.id, cm.created_by, cm.created_at, cm.hidden_at, cm.restored_at, to_jsonb(c) ->> 'area' AS area
           FROM community_missions cm JOIN communities c ON c.id = cm.community_id
           WHERE cm.id = $1 AND cm.mode = 'maratona' AND cm.start_day IS NOT NULL
           FOR NO KEY UPDATE OF cm`,
    fields: 't.title, t.description, c.slug AS community_slug',
    join: 'JOIN communities c ON c.id = t.community_id'
  }
};
const kindOf = (value) => (typeof value === 'string' && Object.hasOwn(KINDS, value) ? KINDS[value] : null);

function parseId(value) {
  const id = typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value) ? Number(value) : value;
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}
const isMissingSchema = (err) => !!err && (err.code === '42703' || err.code === '42P01');

// Uma transação com espera curta por trava. fn devolve a resposta; { undo } desfaz.
async function inTransaction(fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    const out = await fn(client);
    await client.query(out.undo ? 'ROLLBACK' : 'COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    throw err;
  } finally {
    client.release();
  }
}

// ---------- Equipe (antes do portão 18+, como nas outras filas) ----------
function modFail(res, err) {
  if (isMissingSchema(err)) return res.status(503).json({ error: MSG.modUnavailable, code: 'unavailable' });
  return res.status(500).json({ error: MSG.modError });
}

async function queue(kind) {
  const { table, column, fields, join } = KINDS[kind];
  // LEFT JOIN: o escondido continua na lista mesmo se quem denunciou apagou a conta.
  const result = await db.query(
    `SELECT t.id, ${fields}, t.created_at, t.hidden_at, t.hidden_at IS NOT NULL AS hidden,
            COALESCE(json_agg(json_build_object('reason', r.reason, 'details', r.details, 'created_at', r.created_at)
              ORDER BY r.created_at) FILTER (WHERE r.id IS NOT NULL), '[]'::json) AS reports,
            COUNT(r.id)::int AS report_count,
            CASE WHEN bool_or(r.reason = $1) THEN 'alta' ELSE 'normal' END AS priority
     FROM ${table} t ${join}
     LEFT JOIN content_reports r ON r.${column} = t.id AND r.resolved_at IS NULL
     WHERE t.hidden_at IS NOT NULL OR r.id IS NOT NULL
     GROUP BY t.id${join ? ', c.slug' : ''}
     ORDER BY COALESCE(bool_or(r.reason = $1), false) DESC, COALESCE(MIN(r.created_at), t.hidden_at), t.id
     LIMIT 100`,
    [URGENT_REASON]
  );
  return result.rows.map((row) => ({ kind, ...row }));
}

async function peopleQueue() {
  const result = await db.query(
    `SELECT MIN(r.id)::int AS id, u.username, false AS hidden,
            json_agg(json_build_object('reason', r.reason, 'details', r.details, 'created_at', r.created_at,
              'source', r.source, 'source_text', COALESCE(p.content, k.content),
              'source_name', COALESCE(c.name, cm.title))
              ORDER BY r.created_at) AS reports,
            COUNT(*)::int AS report_count,
            CASE WHEN bool_or(r.reason = $1) THEN 'alta' ELSE 'normal' END AS priority
     FROM content_reports r JOIN users u ON u.id = r.reported_user_id
     LEFT JOIN community_posts p ON p.id = r.source_post_id
     LEFT JOIN community_comments k ON k.id = r.source_comment_id
     LEFT JOIN communities c ON c.id = r.source_community_id
     LEFT JOIN community_missions cm ON cm.id = r.source_community_mission_id
     WHERE r.resolved_at IS NULL
     GROUP BY u.id
     ORDER BY bool_or(r.reason = $1) DESC, MIN(r.created_at), MIN(r.id)
     LIMIT 100`,
    [URGENT_REASON]
  );
  return result.rows.map((row) => ({ kind: 'person', ...row }));
}

router.get('/admin', auth, async (req, res) => {
  if (!ensureAdmin(req, res)) return;
  try {
    res.json({
      communities: await queue('community'),
      community_missions: await queue('community_mission'),
      people: await peopleQueue()
    });
  } catch (err) {
    modFail(res, err);
  }
});

// Item travado antes de olhar as denúncias: uma denúncia em curso ou termina
// antes (e entra na conta) ou começa depois (e continua na fila).
router.post('/admin/:kind/:id/:action', auth, async (req, res) => {
  if (!ensureAdmin(req, res)) return;
  const kind = kindOf(req.params.kind);
  const person = req.params.kind === 'person' && req.params.action === 'restore';
  const id = parseId(req.params.id);
  if (!(kind || person) || !id || !['hide', 'restore'].includes(req.params.action)) return res.status(404).json({ error: MSG.modNotFound });
  const seen = Number.isInteger(req.body?.seen_reports) && req.body.seen_reports >= 0 ? req.body.seen_reports : null;
  const hide = req.params.action === 'hide';
  const rule = parseRule(req.body);
  if (hide && !rule) return res.status(400).json(RULE_REQUIRED);
  try {
    const out = await teamTransaction(async (client) => {
      if (person) {
        // Nada para esconder nem travar: só as denúncias lidas aqui se resolvem,
        // e uma que chegue agora continua na fila.
        const pending = (await client.query(OPEN_PERSON_REPORTS_SQL, [id])).rows.map((r) => r.id);
        if (!pending.length || (seen !== null && pending.length > seen)) {
          return { undo: true, status: 409, body: { error: MSG.modNothing } };
        }
        if (await decisionsReady(client)) await recordPersonReviewed(client, pending);
        await client.query('UPDATE content_reports SET resolved_at = NOW() WHERE id = ANY($1::int[])', [pending]);
        return { status: 200, body: { restored: true, id } };
      }
      const item = (await client.query(`SELECT hidden_at, created_by, created_at FROM ${kind.table} WHERE id = $1 FOR NO KEY UPDATE`, [id])).rows[0];
      if (!item) return { undo: true, status: 404, body: { error: MSG.modNotFound } };
      const pending = (await client.query(
        `SELECT id FROM content_reports WHERE ${kind.column} = $1 AND resolved_at IS NULL`, [id]
      )).rows.map((r) => r.id);
      if ((!item.hidden_at && !pending.length) || (!hide && seen !== null && pending.length > seen)) {
        return { undo: true, status: 409, body: { error: MSG.modNothing } };
      }
      const recorded = await decisionsReady(client);
      if (hide) {
        if (!recorded) return { undo: true, status: 503, body: DECISIONS_UNAVAILABLE };
        await client.query(`UPDATE ${kind.table} SET hidden_at = NOW() WHERE id = $1 AND hidden_at IS NULL`, [id]);
        await recordTeamHide(client, {
          userId: item.created_by, kind: req.params.kind, itemId: id, itemDate: item.created_at, rule, fromReport: true
        }, !!item.hidden_at);
        await recordOutcomes(client, req.params.kind, 'removed', { itemId: id });
        return { status: 200, body: { hidden: true, id } };
      }
      if (recorded) {
        await recordOutcomes(client, req.params.kind, 'kept', { itemId: id });
        await revertHide(client, req.params.kind, id);
      }
      await client.query(`UPDATE ${kind.table} SET hidden_at = NULL, restored_at = NOW() WHERE id = $1`, [id]);
      await client.query('UPDATE content_reports SET resolved_at = NOW() WHERE id = ANY($1::int[])', [pending]);
      return { status: 200, body: { restored: true, id } };
    });
    res.status(out.status).json(out.body);
  } catch (err) {
    modFail(res, err);
  }
});

// ---------- Denunciar (login e 18+, como o resto da comunidade) ----------
router.use(makeAdultGate(db).gate);

router.post('/', auth, async (req, res) => {
  const userId = Number(req.user.userId);
  const { kind: kindName, id: rawId, reason, details } = req.body || {};

  if (tooLongToFilter(details)) return res.status(400).json({ error: MSG.tooLong });
  // Crise primeiro: o texto não é guardado, e toda resposta leva a ajuda. A
  // porta 18+ já pausou os avisos.
  const crisisLevel = typeof details === 'string' ? classifyNote(details) : null;
  const answer = (status, body) => {
    if (!crisisLevel) return res.status(status).json(body);
    const saved = status === 201;
    return res.status(saved ? 201 : 200).json({
      reported: saved, crisis: true, crisis_level: crisisLevel, message: saved ? MSG.crisisSaved : MSG.crisisNotSent
    });
  };

  const person = kindName === 'person';
  const kind = person ? { column: 'reported_user_id' } : kindOf(kindName);
  if (!kind) return answer(400, { error: MSG.kind, code: 'invalid_kind' });
  if (!isValidReason(reason)) return answer(400, { error: MSG.reason, code: 'invalid_reason' });
  if (details != null && typeof details !== 'string') return answer(400, { error: MSG.notText });
  const text = crisisLevel ? '' : (details || '').trim();
  if (noteLength(text) > NOTE_MAX_CHARS) return answer(400, { error: MSG.tooLong });
  const id = person ? null : parseId(rawId);
  if (!person && !id) return answer(404, { error: MSG.notFound });

  try {
    const out = await inTransaction(async (client) => {
      const refuse = (status, body) => ({ undo: true, status, body });
      const me = await client.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId]);
      // A conta foi excluída enquanto este pedido esperava.
      if (!me.rows[0]) return refuse(404, { error: MSG.notFound });
      const item = person
        ? await resolvePerson(client, userId, req.body)
        : (await client.query(kind.find, [id])).rows[0];
      if (!item) return refuse(404, { error: MSG.notFound });
      if (item.created_by != null && Number(item.created_by) === userId) return refuse(400, { error: MSG.own, code: 'own_content' });
      if (person && item.id === userId) return refuse(400, { error: MSG.ownPerson, code: 'own_content' });
      if (isOfficial(item)) return refuse(400, { error: MSG.official, code: 'official' });

      // Espera aqui uma exclusão de conta da pessoa denunciada, antes de segurar
      // o post de origem: na ordem contrária, uma esperaria pela outra.
      if (person && !(await client.query('SELECT id FROM users WHERE id = $1 FOR KEY SHARE', [item.id])).rows[0]) {
        return refuse(404, { error: MSG.notFound });
      }

      const participates = !person && await reporterParticipates(userId, item, client);
      const inserted = await client.query(
        `INSERT INTO content_reports (${kind.column}, reporter_id, reason, details, fast_track, created_at,
           source, source_post_id, source_comment_id, source_community_id, source_community_mission_id)
         SELECT $1, $2, $3::varchar, $4, $3::varchar = $5 AND $6 AND (
           SELECT COUNT(*) FROM content_reports
           WHERE reporter_id = $2 AND fast_track AND created_at > NOW() - INTERVAL '24 hours'
         ) < $7, clock_timestamp(), $8, $9, $10, $11, $12
         ON CONFLICT DO NOTHING`,
        [item.id, userId, reason, text || null, URGENT_REASON, participates && !item.restored_at, FAST_TRACK_PER_DAY,
          item.source || null, ...[['post'], ['comment'], ['community', 'ranking'], ['community_mission']]
            .map((from) => (from.includes(item.source) ? item.source_id : null))]
      );
      if (inserted.rowCount !== 1) return refuse(409, { error: MSG.duplicate, already_reported: true });
      const today = await client.query(
        `SELECT COUNT(*)::int AS total FROM content_reports
         WHERE reporter_id = $1 AND created_at > NOW() - INTERVAL '24 hours'`,
        [userId]
      );
      if (today.rows[0].total > REPORTS_PER_DAY) return refuse(429, { error: MSG.limit, code: 'report_limit' });

      if (!person && !item.hidden_at) {
        const rows = (await client.query(
          // fast_track já nasce falso num item que a equipe conferiu.
          `SELECT reporter_id, reason, fast_track, 1 AS total FROM content_reports
           WHERE ${kind.column} = $1 AND resolved_at IS NULL`,
          [id]
        )).rows;
        const counted = await countingReportRows(rows, item, client, [[userId, participates]]);
        if (shouldHide(counted)) {
          await client.query(`UPDATE ${kind.table} SET hidden_at = NOW() WHERE id = $1`, [id]);
          await recordAutomaticHide(client, {
            userId: item.created_by, kind: kindName, itemId: id, itemDate: item.created_at, reason: pickHiddenReason(counted)
          });
        }
      }
      return { status: 201, body: { reported: true, message: MSG.done } };
    });
    if (out.status === 201) {
      noticeReportAfterResponse(reason);
      noticeDecisionsAfterResponse();
    }
    return answer(out.status, out.body);
  } catch (err) {
    // Sem log: nada do pedido vai para o console.
    // O post ou comentário de origem saiu enquanto este pedido esperava.
    if (err && err.code === '23503') return answer(404, { error: MSG.notFound });
    if (isMissingSchema(err)) return answer(503, { error: MSG.unavailable, code: 'unavailable' });
    return answer(500, { error: MSG.error });
  }
});

// Bloquear por onde a pessoa apareceu: ranking, post, comentário, ou o que ela
// criou. As mesmas regras e frases do bloqueio em posts. Não precisa da 035.
router.post('/block', auth, async (req, res) => {
  try {
    const found = await resolvePerson(db, Number(req.user.userId), req.body || {});
    if (found && isOfficial(found)) return res.status(400).json({ error: MSG.officialBlock, code: 'official' });
    return await blockAuthor(req, res, found ? found.id : null);
  } catch (err) {
    return blockFailed(res, err);
  }
});

module.exports = router;
