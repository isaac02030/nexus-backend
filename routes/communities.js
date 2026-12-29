// ============================================
// NEXUS — Rotas das Comunidades
// Fase 5 — Modo Liga
// ============================================

const express  = require('express');
const { db } = require('../lib/db');
const auth     = require('../middleware/auth');
const { classifyNote } = require('../lib/crisis-filter');
const { pausarAvisosPorCrise } = require('../lib/reminder-pause');
// Posts e comentários: o filtro de crise de sempre + a lista de transtorno
// alimentar (decisão de 27/11, revisão do profissional em 02/12).
const { checkCommunityText, crisisResponseFields, noticeResponseFields } = require('../lib/eating-filter');
const { NOTE_MAX_CHARS, noteLength, tooLongToFilter } = require('../lib/note-limit');
const { ensureAdmin } = require('../lib/admin');
const { noticeReportAfterResponse } = require('../lib/report-notice');
const { noticeDecisionsAfterResponse } = require('../lib/decision-notice');
const { makeAdultGate, adultRequiredBody } = require('../lib/adult-gate');
const {
  rankBySubject, areaLabel, isValidArea, AREA_INVALID_MESSAGE,
  isReadOnlyCommunity, READ_ONLY_MESSAGE, isEmojiIcon
} = require('../lib/community-access');
const { MERIT_RULE, meritCountSql, meritConditionSql, titleFor, nextTitle } = require('../lib/merit');
const { ownOrDuoMissionSql } = require('../lib/mission-participation');
const { andNotBlocked, andCreatorNotBlocked, blockedEitherWay, blockAuthor, blockFailed, BLOCK_NOT_FOUND_MESSAGE } = require('../lib/community-blocks');
const { rankingRef } = require('../lib/reported-person');
const { avatarSql, cleanAvatar } = require('../lib/avatars');
const { hiddenSql, pausedBody, publicCommunity, hiddenCommunityGate } = require('../lib/hidden-content');
const { denySuspended, suspendedSql } = require('../lib/suspension');
const {
  RULE_REQUIRED, DECISIONS_UNAVAILABLE, parseRule, decisionsReady, teamTransaction,
  recordDecision, revertHide, recordAutomaticHide, recordCommentsWithPost, recordOutcomes
} = require('../lib/moderation-decisions');
// A regra da denúncia é lida no módulo a cada pedido (os testes trocam).
const participationRules = require('../lib/community-participation');
const { participationOf, participationFor, participationLockedBody, countingReportRows, reporterParticipates } = participationRules;
const { deviceTimezoneFromRequest } = require('../lib/reminder-schedule');
const {
  URGENT_REASON,
  FAST_TRACK_PER_DAY,
  REPEAT_ALERT_POSTS,
  isValidReason,
  reasonLabel,
  pickHiddenReason,
  shouldHide,
  hiddenMessage
} = require('../lib/post-reports');
const {
  PAGE_SIZE, CONTINUOUS_PAGE_SIZE, HIGHLIGHTS_MAX, HIGHLIGHTS_DAYS,
  encodeCursor, decodeCursor, dayDone
} = require('../lib/community-feed');
const { missionForViewer } = require('../lib/mission-public');
const router   = express.Router();

// Posts do fórum: mesmo limite de tamanho da frase do check-in (280
// caracteres reais) e no máximo 3 posts por pessoa a cada 24 horas,
// somando todas as comunidades.
const POST_MAX_CHARS = NOTE_MAX_CHARS;
// Bloquear pessoa (PR 0, 22/12). Resposta neutra: não diz se já havia bloqueio.
const POSTS_PER_DAY = 3;

const POST_CRISIS_MESSAGE = 'Seu post não foi publicado. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';
const POST_NOT_TEXT_MESSAGE = 'O post precisa ser um texto. Escreva de novo e envie.';
const POST_EMPTY_MESSAGE = 'O post está vazio. Escreva alguma coisa e envie.';
const POST_TOO_LONG_MESSAGE = `O post passou de ${POST_MAX_CHARS} caracteres. Encurte um pouco e envie de novo.`;
const POST_NOT_MEMBER_MESSAGE = 'Só membros desta comunidade podem publicar. Entre na comunidade e tente de novo.';
// Antes da migração 013 (áreas), ninguém posta: falha segura, sem 500.
const POST_AREAS_UNAVAILABLE_MESSAGE = 'Os posts ainda não estão disponíveis. Tente de novo mais tarde.';
const RECOMMEND_UNAVAILABLE_MESSAGE = 'As recomendações ainda não estão disponíveis. Tente de novo mais tarde.';
const RECOMMEND_NO_AREA_MESSAGE = 'Esta missão não tem área. As recomendações aparecem para missões com área.';
const RECOMMEND_NOT_FOUND_MESSAGE = 'Missão não encontrada.';
const RECOMMEND_LIMIT = 20;

// Criar comunidade (decisões de 26/11: quem concluiu uma missão de 30 dias;
// área obrigatória). Textos novos para o sim do dono do projeto.
const CREATE_MIN_DAYS = 30;
const CREATE_NAME_MAX = 40;
const CREATE_TOPIC_MAX = 30;
const CREATE_DESCRIPTION_MAX = 200;
// Contra spam: no máximo 1 comunidade criada por pessoa a cada 7 dias
// (proposta; o número é fácil de trocar).
const CREATE_PER_WEEK = 1;
const CREATE_RESERVED_SLUGS = ['admin', 'suggest', 'smart-suggest', 'recommended', 'merit'];
const CREATE_CRISIS_MESSAGE = 'A comunidade não foi criada. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';
const CREATE_LOCKED_MESSAGE = 'Criar uma comunidade abre depois que você concluir uma missão de 30 dias.';
const CREATE_NAME_MESSAGE = `Dê um nome à comunidade, com até ${CREATE_NAME_MAX} caracteres.`;
const CREATE_NAME_LETTERS_MESSAGE = 'Use letras ou números no nome da comunidade.';
const CREATE_TOPIC_MESSAGE = `O assunto passou de ${CREATE_TOPIC_MAX} caracteres. Encurte um pouco e envie de novo.`;
const CREATE_DESCRIPTION_MESSAGE = `As regras passaram de ${CREATE_DESCRIPTION_MAX} caracteres. Encurte um pouco e envie de novo.`;
const CREATE_TEXT_MESSAGE = 'O nome, o assunto e as regras precisam ser texto. Escreva de novo e envie.';
const CREATE_DUPLICATE_MESSAGE = 'Já existe uma comunidade com esse nome.';
const CREATE_RATE_LIMIT_MESSAGE = 'Você já criou uma comunidade nesta semana. Tente de novo daqui a alguns dias.';
const CREATE_UNAVAILABLE_MESSAGE = 'Criar uma comunidade ainda não está disponível. Tente de novo mais tarde.';
const CREATE_ICON_MESSAGE = 'O ícone precisa ser um emoji. Escolha outro e envie de novo.';
const CREATE_SERVER_ERROR_MESSAGE = 'Não deu para criar a comunidade agora. Tente de novo daqui a pouco.';

// Texto curto opcional: espaços juntados; vazio vira null; não texto = erro.
function optionalText(value) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false };
  const text = value.replace(/\s+/g, ' ').trim();
  return { ok: true, value: text || null };
}

function slugOf(name) {
  return name.toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
    .replace(/-$/, '');
}
const POST_RATE_LIMIT_MESSAGE = `Você já publicou ${POSTS_PER_DAY} posts nas últimas 24 horas. Tente de novo amanhã.`;
const POST_SERVER_ERROR_MESSAGE = 'Não deu para publicar agora. Tente de novo daqui a pouco.';

// Mérito e ranking (PR D). Textos para o sim do dono do projeto.
const MERIT_SERVER_ERROR_MESSAGE = 'Não deu para abrir o mérito agora. Tente de novo daqui a pouco.';
const RANKING_TOP = 3;

// Denúncia de posts (regras em lib/post-reports.js).
const REPORT_DONE_MESSAGE = 'Obrigado. Sua denúncia foi registrada.';
const REPORT_CRISIS_SAVED_MESSAGE = 'Sua denúncia foi registrada, sem o texto que você escreveu. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';
const REPORT_CRISIS_NOT_SENT_MESSAGE = 'Sua denúncia não foi enviada. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';
const REPORT_REASON_MESSAGE = 'Escolha um dos motivos da lista e envie de novo.';
const REPORT_DETAILS_NOT_TEXT_MESSAGE = 'O comentário precisa ser um texto. Escreva de novo e envie.';
const REPORT_DETAILS_TOO_LONG_MESSAGE = `O comentário passou de ${NOTE_MAX_CHARS} caracteres. Encurte um pouco e envie de novo.`;
const REPORT_POST_NOT_FOUND_MESSAGE = 'Post não encontrado. Ele pode ter sido apagado.';
const REPORT_OWN_POST_MESSAGE = 'Você não pode denunciar o seu próprio post.';
const REPORT_DUPLICATE_MESSAGE = 'Você já denunciou este post. Uma denúncia por pessoa já basta, obrigado.';
const REPORT_UNAVAILABLE_MESSAGE = 'A denúncia ainda não está disponível. Tente de novo mais tarde.';
const REPORT_SERVER_ERROR_MESSAGE = 'Não deu para enviar a denúncia agora. Tente de novo daqui a pouco.';

// Apoios e lista por cursor (PR C, migração 015). Textos para o sim do dono.
const SUPPORT_OWN_POST_MESSAGE = 'Você não pode apoiar o seu próprio post.';
const SUPPORT_DUPLICATE_MESSAGE = 'Você já apoiou este post.';
const SUPPORT_UNAVAILABLE_MESSAGE = 'O apoio ainda não está disponível. Tente de novo mais tarde.';
const SUPPORT_SERVER_ERROR_MESSAGE = 'Não deu para concluir agora. Tente de novo daqui a pouco.';
const FEED_UNAVAILABLE_MESSAGE = 'A lista de posts ainda não está disponível. Tente de novo mais tarde.';
const FEED_CURSOR_MESSAGE = 'Não deu para carregar mais posts. Abra a comunidade de novo.';
const FEED_SCROLL_HINT = 'Registre o dia para a lista rolar sozinha.';

// Saída da comunidade: a pessoa sai só de si mesma. Os posts ficam.
const LEAVE_NOT_MEMBER_MESSAGE = 'Você já não participa desta comunidade.';
const LEAVE_OWNER_MESSAGE = 'Você cuida desta comunidade. Não dá para sair enquanto for a pessoa responsável por ela.';
const LEAVE_SERVER_ERROR_MESSAGE = 'Não deu para sair agora. Tente de novo daqui a pouco.';

// Comentários nos posts (migração 018). Mesmo limite de texto do post e,
// por pessoa, no máximo 10 comentários em 24 horas somando comunidades.
// A crise vem antes de tudo: o texto não é gravado nem escrito em log.
const COMMENT_MAX_CHARS = NOTE_MAX_CHARS;
const COMMENTS_PER_DAY = 10;
const COMMENT_CRISIS_MESSAGE = 'Seu comentário não foi enviado. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';
const COMMENT_NOT_TEXT_MESSAGE = 'O comentário precisa ser um texto. Escreva de novo e envie.';
const COMMENT_EMPTY_MESSAGE = 'O comentário está vazio. Escreva alguma coisa e envie.';
const COMMENT_TOO_LONG_MESSAGE = `O comentário passou de ${COMMENT_MAX_CHARS} caracteres. Encurte um pouco e envie de novo.`;
const COMMENT_NOT_MEMBER_MESSAGE = 'Só membros desta comunidade podem comentar. Entre na comunidade e tente de novo.';
const COMMENT_READ_ONLY_MESSAGE = 'Esta comunidade é só para leitura. Não dá para comentar.';
const COMMENT_RATE_LIMIT_MESSAGE = `Você já enviou ${COMMENTS_PER_DAY} comentários nas últimas 24 horas. Tente de novo mais tarde.`;
const COMMENT_UNAVAILABLE_MESSAGE = 'Os comentários ainda não estão disponíveis. Tente de novo mais tarde.';
const COMMENT_SERVER_ERROR_MESSAGE = 'Não deu para concluir agora. Tente de novo daqui a pouco.';
const COMMENT_POST_NOT_FOUND_MESSAGE = 'Post não encontrado. Ele pode ter sido apagado.';
const COMMENT_NOT_FOUND_MESSAGE = 'Comentário não encontrado. Ele pode ter sido apagado.';
const COMMENT_OWN_REPORT_MESSAGE = 'Você não pode denunciar o seu próprio comentário.';
const COMMENT_DUPLICATE_REPORT_MESSAGE = 'Você já denunciou este comentário. Uma denúncia por pessoa já basta, obrigado.';
const COMMENT_REPORT_DONE_MESSAGE = 'Obrigado. Sua denúncia foi registrada.';
const COMMENT_REPORT_CRISIS_SAVED_MESSAGE = 'Sua denúncia foi registrada, sem o texto que você escreveu. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';
const COMMENT_REPORT_CRISIS_NOT_SENT_MESSAGE = 'Sua denúncia não foi enviada. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';
const COMMENT_DETAILS_NOT_TEXT_MESSAGE = 'O texto da denúncia precisa ser um texto. Escreva de novo e envie.';
const COMMENT_DETAILS_TOO_LONG_MESSAGE = `O texto da denúncia passou de ${NOTE_MAX_CHARS} caracteres. Encurte um pouco e envie de novo.`;
const COMMENT_SUPPORT_OWN_MESSAGE = 'Você não pode apoiar o seu próprio comentário.';
const COMMENT_SUPPORT_DUPLICATE_MESSAGE = 'Você já apoiou este comentário.';
const COMMENTS_MAX_SHOWN = 100;

// Moderação (só admin).
const MOD_POST_NOT_FOUND_MESSAGE = 'Post não encontrado.';
const MOD_NOTHING_PENDING_MESSAGE = 'Este post não tem denúncia para conferir, ou chegou uma nova. Abra a lista de novo.';
const MOD_COMMENT_NOT_FOUND_MESSAGE = 'Comentário não encontrado.';
const MOD_COMMENT_NOTHING_PENDING_MESSAGE = 'Este comentário não tem denúncia para conferir, ou chegou uma nova. Abra a lista de novo.';
const MOD_COMMENTS_UNAVAILABLE_MESSAGE = 'A moderação de comentários ainda não está disponível: falta aplicar a migração 018.';
const MOD_UNAVAILABLE_MESSAGE = 'A moderação ainda não está disponível: falta aplicar a migração 005.';
const MOD_SERVER_ERROR_MESSAGE = 'Não deu para concluir agora. Tente de novo daqui a pouco.';

// Portão 18+ (lib/adult-gate.js): vale para tudo daqui, menos o admin.
const { hasAdultConfirmation, gate: adultGate } = makeAdultGate(db);

// Coluna ou tabela que ainda não existe (migração não aplicada).
function isMissingSchema(err) {
  return err && (err.code === '42703' || err.code === '42P01');
}

// Id de post: inteiro positivo que cabe num INTEGER do Postgres.
function parsePostId(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/.test(value)) return null;
  const id = Number(value);
  return id <= 2147483647 ? id : null;
}

const CATEGORY_PROGRESS_SELECT = `
  COALESCE((
    SELECT COUNT(DISTINCT ch.day_number)
    FROM missions m2
    JOIN checkins ch ON ch.mission_id = m2.id
    WHERE ch.user_id = $1
      AND ch.completed = true
      AND m2.category = c.category
      AND (m2.user_id = $1 OR m2.partner_id = $1)
  ), 0) AS total_days,
  COALESCE((
    SELECT COUNT(*)
    FROM missions m3
    WHERE (m3.user_id = $1 OR m3.partner_id = $1)
      AND m3.category = c.category
      AND m3.status = 'completed'
  ), 0) AS missions_done
`;

// Decisão de 26/11 (áreas): ler o fórum é aberto a quem passou pelo
// portão 18+, sem precisar de missão nem de ser membro. Decisão de 30/11:
// participar pede 7 dias cumpridos numa missão da área
// (lib/community-participation.js); postar pede também ser membro.
// participation: quanto falta, para o site mostrar sem outra chamada.
// As missões internas continuam com a regra antiga até o PR da Maratona.
function getCommunityAccess(community, post) {
  const isMember = !!community?.is_member;
  const missionsDone = Number(community?.missions_done) || 0;
  const totalDays = Number(community?.total_days) || 0;
  const canPostForum = isMember && !!post?.ok;
  const canCreateInternalMissions = isMember && missionsDone >= 1;
  const canViewInternalMissions = isMember && (totalDays >= 5 || missionsDone >= 1);

  const access = {
    is_member: isMember,
    missions_done: missionsDone,
    total_days: totalDays,
    can_read_forum: true,
    can_post_forum: canPostForum,
    post_code: !isMember && post?.ok ? 'not_member' : (post?.code || 'unavailable'),
    post_requirement: !isMember && post?.ok ? POST_NOT_MEMBER_MESSAGE : (post?.ok ? '' : (post?.message || POST_AREAS_UNAVAILABLE_MESSAGE)),
    participation: post?.participation || null,
    can_view_internal_missions: canViewInternalMissions,
    can_create_internal_missions: canCreateInternalMissions,
    mission_requirement: 'Conclui 1 missão nesta categoria para criares missões internas.'
  };
  if (!community?.hidden_at) return access;
  const paused = pausedBody();
  return { ...access, can_post_forum: false, post_code: paused.code, post_requirement: paused.error };
}

// Pode participar desta comunidade (postar, comentar, apoiar)? Decisão de
// 30/11: 7 dias cumpridos numa missão da área (lib/community-participation).
// Devolve ok, o resumo participation e, se não pode, o corpo da recusa (body).
// Antes da 013 (sem a coluna area): não, com um aviso calmo (unavailable),
// nunca um 500. Quem já era membro sem os 7 dias continua membro e lê; a
// trava vale para participar.
async function checkPostAccess(userId, community, deviceTimezone = null) {
  const unavailable = { ok: false, code: 'unavailable', unavailable: true, message: POST_AREAS_UNAVAILABLE_MESSAGE };
  if (!community || !Object.prototype.hasOwnProperty.call(community, 'area')) return unavailable;
  let participation;
  try {
    participation = isValidArea(community.area)
      ? await participationOf(userId, community.area, db, new Date(), deviceTimezone)
      : participationFor(0, null);
  } catch (err) {
    if (isMissingSchema(err)) return unavailable;
    throw err;
  }
  // Só leitura / em breve (lib/community-access.js).
  if (isReadOnlyCommunity(community.slug)) {
    return {
      ok: false, code: 'read_only', message: READ_ONLY_MESSAGE, participation,
      body: { error: READ_ONLY_MESSAGE, code: 'read_only', locked: true }
    };
  }
  if (participation.allowed) return { ok: true, code: 'ok', participation };
  const body = participationLockedBody(participation);
  return { ok: false, code: body.code, message: body.message, participation, body };
}

// Trava de participar fora do post (entrar, apoiar): null se pode, ou o
// status e o corpo da resposta.
async function participationRefusal(userId, community, deviceTimezone = null) {
  const access = await checkPostAccess(userId, community, deviceTimezone);
  if (access.ok) return null;
  if (access.unavailable) return { status: 503, body: { error: POST_AREAS_UNAVAILABLE_MESSAGE, code: 'unavailable' } };
  return { status: 403, body: access.body };
}

// O post é de quem pede? (is_mine). O user_id serve só dentro do servidor,
// para saber o dono, filtrar escondidos e conferir apoios. Nunca sai na resposta.
function isMine(authorId, userId) {
  return authorId != null && Number(authorId) === Number(userId);
}

// ============================================
// MODERAÇÃO (só admin, o mesmo critério de routes/insights.js)
// GET    /api/communities/admin/hidden-posts           → posts escondidos
// POST   /api/communities/admin/posts/:postId/restore  → volta a aparecer; se
//        o post ainda está visível, ignora as denúncias que ele tem
// DELETE /api/communities/admin/posts/:postId   { rule } → apaga de vez
// GET    /api/communities/admin/comments               → comentários denunciados
// POST   /api/communities/admin/comments/:commentId/restore → restaura ou ignora
// DELETE /api/communities/admin/comments/:commentId { rule } → apaga de vez
// Ficam antes do portão 18+ e de /:slug. Quem denunciou não aparece: só
// motivo, comentário e alertas. rule: a regra quebrada, 1 a 4, obrigatória ao
// apagar (lib/moderation-decisions.js).
// ============================================
router.get('/admin/hidden-posts', auth, async (req, res) => {
  if (!ensureAdmin(req, res)) return;
  try {
    const result = await db.query(
      `SELECT cp.id, cp.community_id, c.slug AS community_slug, cp.user_id,
              u.username, cp.content, cp.created_at, cp.hidden_at, cp.hidden_reason,
              COALESCE((
                SELECT json_agg(json_build_object(
                         'reason', r.reason,
                         'details', r.details,
                         'created_at', r.created_at
                       ) ORDER BY r.created_at)
                FROM community_post_reports r
                WHERE r.post_id = cp.id
              ), '[]'::json) AS reports,
              EXISTS (
                SELECT 1 FROM community_post_reports r2
                WHERE r2.post_id = cp.id AND r2.reason = $1
              ) AS urgent,
              EXISTS (
                SELECT 1 FROM community_post_reports r3
                WHERE r3.post_id = cp.id
                  AND r3.hid_post_at IS NOT NULL
                  AND (
                    SELECT COUNT(DISTINCT r4.post_id)
                    FROM community_post_reports r4
                    WHERE r4.reporter_id = r3.reporter_id
                      AND r4.hid_post_at > NOW() - INTERVAL '24 hours'
                  ) >= $2
              ) AS repeat_reporter_alert
       FROM community_posts cp
       JOIN communities c ON c.id = cp.community_id
       JOIN users u ON u.id = cp.user_id
       WHERE cp.hidden_at IS NOT NULL
       ORDER BY urgent DESC, cp.hidden_at ASC
       LIMIT 100`,
      [URGENT_REASON, REPEAT_ALERT_POSTS]
    );
    // Fila de denúncias que ainda não esconderam o post (decisão de 01/12):
    // a de quem não participa da área (sem os 7 dias) não esconde sozinha e
    // vem para cá; as de quem participa e ainda não chegaram a 3 também.
    // Só denúncias depois da última restauração. repeat_reporter_alert:
    // alguém que denunciou este post denunciou 2 ou mais posts nas últimas
    // 24 horas (sem dizer quem).
    const pendingRes = await db.query(
      `SELECT cp.id, cp.community_id, c.slug AS community_slug, cp.user_id,
              u.username, cp.content, cp.created_at,
              json_agg(json_build_object(
                'reason', r.reason,
                'details', r.details,
                'created_at', r.created_at
              ) ORDER BY r.created_at) AS reports,
              bool_or(r.reason = $1) AS urgent,
              bool_or((
                SELECT COUNT(DISTINCT r4.post_id)
                FROM community_post_reports r4
                WHERE r4.reporter_id = r.reporter_id
                  AND r4.created_at > NOW() - INTERVAL '24 hours'
              ) >= $2) AS repeat_reporter_alert,
              MIN(r.created_at) AS first_report_at
       FROM community_posts cp
       JOIN communities c ON c.id = cp.community_id
       JOIN users u ON u.id = cp.user_id
       JOIN community_post_reports r
         ON r.post_id = cp.id
        AND (cp.restored_at IS NULL OR r.created_at > cp.restored_at)
       WHERE cp.hidden_at IS NULL
       GROUP BY cp.id, c.slug, u.username
       ORDER BY urgent DESC, first_report_at ASC
       LIMIT 100`,
      [URGENT_REASON, REPEAT_ALERT_POSTS]
    );
    // Prioridade alta: alguma denúncia "perigoso" (saúde). Vêm primeiro.
    // repeat_reporter_alert: alguém que ajudou a esconder este post escondeu
    // 2 ou mais posts nas últimas 24 horas. Só o alerta, nunca quem é.
    res.json({
      posts: result.rows.map(({ urgent, user_id: _autor, ...post }) => ({
        ...post,
        priority: urgent ? 'alta' : 'normal',
        hidden_reason_label: reasonLabel(post.hidden_reason)
      })),
      // Denunciados e ainda visíveis (o admin confere; apagar já existe).
      pending: pendingRes.rows.map(({ urgent, user_id: _autor, first_report_at: _f, ...post }) => ({
        ...post,
        hidden: false,
        priority: urgent ? 'alta' : 'normal'
      }))
    });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: MOD_UNAVAILABLE_MESSAGE });
    res.status(500).json({ error: MOD_SERVER_ERROR_MESSAGE });
  }
});

// Quantas denúncias a tela mostrou (seen_reports, opcional). Se chegou outra
// depois que a lista foi aberta, restaurar ou ignorar responde 409, para a
// denúncia nova não sumir sem ninguém ler. Sem o campo, vale como antes.
function seenReports(body) {
  const n = body && body.seen_reports;
  return Number.isInteger(n) && n >= 0 && n <= 1000000 ? n : null;
}

// Restaurar ou ignorar, com o item travado ANTES de contar as denúncias.
// Uma denúncia em andamento segura a mesma trava: ou ela termina antes e entra
// na conta (409, a equipe lê de novo), ou começa depois e fica com hora
// posterior a restored_at (clock_timestamp() no INSERT), e volta para a fila.
// O UPDATE vem num comando separado para enxergar o que a espera deixou gravado.
// Ordem das travas na Comunidade: pessoa -> post OU comentário -> denúncias.
// Aqui só o item, um por vez; excluir conta trava os itens antes das denúncias.
// Junto: a decisão de esconder fica «desfeita» e quem denunciou recebe «kept»
// (antes do UPDATE, que fecha as denúncias). Sem a 036, só restaura.
async function restoreLocked(kind, lockSql, updateSql, id, seen) {
  const out = await teamTransaction(async (client) => {
    if (!(await client.query(lockSql, [id])).rows[0]) return { undo: true, outcome: 'missing' };
    const recorded = await decisionsReady(client);
    if (recorded) await recordOutcomes(client, kind, 'kept', { itemId: id });
    if ((await client.query(updateSql, [id, seen])).rowCount !== 1) return { undo: true, outcome: 'nothing' };
    if (recorded) await revertHide(client, kind, id);
    return { outcome: 'restored' };
  });
  return out.outcome;
}

// Apagar de vez, com a regra que a equipe escolheu. Denúncias e apoios (e, no
// post, os comentários) saem por ON DELETE CASCADE: o que fica para cada pessoa
// se grava antes. Ordem das travas: post -> comentários dele, por número.
async function deleteLocked(kind, id, rule) {
  const { table, reports, column } = kind === 'post'
    ? { table: 'community_posts', reports: 'community_post_reports', column: 'post_id' }
    : { table: 'community_comments', reports: 'community_comment_reports', column: 'comment_id' };
  const out = await teamTransaction(async (client) => {
    if (!await decisionsReady(client)) return { undo: true, outcome: 'unavailable' };
    const item = (await client.query(
      `SELECT i.user_id, i.created_at,
              i.hidden_at IS NOT NULL OR EXISTS (SELECT 1 FROM ${reports} r WHERE r.${column} = i.id) AS reported
       FROM ${table} i WHERE i.id = $1 FOR UPDATE OF i`,
      [id]
    )).rows[0];
    if (!item) return { undo: true, outcome: 'missing' };
    await recordDecision(client, {
      userId: item.user_id, measure: 'deleted', kind, itemId: id, itemDate: item.created_at, rule, fromReport: item.reported
    });
    await recordOutcomes(client, kind, 'removed', { itemId: id });
    if (kind === 'post') {
      await client.query('SELECT id FROM community_comments WHERE post_id = $1 ORDER BY id FOR UPDATE', [id]);
      await recordOutcomes(client, 'comment', 'removed', { postId: id });
      await recordCommentsWithPost(client, id);
    }
    await client.query(`DELETE FROM ${table} WHERE id = $1`, [id]);
    return { outcome: 'deleted' };
  });
  return out.outcome;
}

router.post('/admin/posts/:postId/restore', auth, async (req, res) => {
  if (!ensureAdmin(req, res)) return;
  const postId = parsePostId(req.params.postId);
  if (!postId) return res.status(404).json({ error: MOD_POST_NOT_FOUND_MESSAGE });
  try {
    // restored_at: daqui em diante só contam denúncias novas. A contagem é a
    // mesma que a lista mostra: no escondido, todas; no visível, só as novas.
    const outcome = await restoreLocked(
      'post',
      'SELECT id FROM community_posts WHERE id = $1 FOR UPDATE',
      `UPDATE community_posts
       SET hidden_at = NULL, hidden_reason = NULL, restored_at = NOW()
       WHERE id = $1
         AND (hidden_at IS NOT NULL OR EXISTS (
           SELECT 1 FROM community_post_reports r
           WHERE r.post_id = community_posts.id
             AND (community_posts.restored_at IS NULL OR r.created_at > community_posts.restored_at)
         ))
         AND ($2::int IS NULL OR (
           SELECT COUNT(*) FROM community_post_reports r
           WHERE r.post_id = community_posts.id
             AND (community_posts.hidden_at IS NOT NULL
               OR community_posts.restored_at IS NULL
               OR r.created_at > community_posts.restored_at)
         ) <= $2::int)
       RETURNING id`,
      postId, seenReports(req.body)
    );
    if (outcome === 'missing') return res.status(404).json({ error: MOD_POST_NOT_FOUND_MESSAGE });
    if (outcome === 'nothing') return res.status(409).json({ error: MOD_NOTHING_PENDING_MESSAGE });
    res.json({ restored: true, post_id: postId });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: MOD_UNAVAILABLE_MESSAGE });
    res.status(500).json({ error: MOD_SERVER_ERROR_MESSAGE });
  }
});

router.delete('/admin/posts/:postId', auth, async (req, res) => {
  if (!ensureAdmin(req, res)) return;
  const postId = parsePostId(req.params.postId);
  if (!postId) return res.status(404).json({ error: MOD_POST_NOT_FOUND_MESSAGE });
  const rule = parseRule(req.body);
  if (!rule) return res.status(400).json(RULE_REQUIRED);
  try {
    const outcome = await deleteLocked('post', postId, rule);
    if (outcome === 'unavailable') return res.status(503).json(DECISIONS_UNAVAILABLE);
    if (outcome === 'missing') return res.status(404).json({ error: MOD_POST_NOT_FOUND_MESSAGE });
    res.json({ deleted: true, post_id: postId });
  } catch (err) {
    res.status(500).json({ error: MOD_SERVER_ERROR_MESSAGE });
  }
});

// Comentários denunciados: os escondidos e os que ainda estão visíveis, numa
// lista só (hidden diz qual é). Só denúncias depois da última restauração.
// Nunca sai quem escreveu nem quem denunciou (nem nome, nem número).
// LEFT JOIN: um comentário escondido continua na lista mesmo se quem
// denunciou apagou a conta (a denúncia sai junto).
router.get('/admin/comments', auth, async (req, res) => {
  if (!ensureAdmin(req, res)) return;
  try {
    const result = await db.query(
      `SELECT cc.id, cc.content, cc.created_at, cc.hidden_at, cc.hidden_reason,
              COALESCE(json_agg(json_build_object(
                'reason', r.reason,
                'details', r.details,
                'created_at', r.created_at
              ) ORDER BY r.created_at) FILTER (WHERE r.id IS NOT NULL), '[]'::json) AS reports,
              COUNT(r.id)::int AS report_count,
              (COALESCE(cc.hidden_reason = $1, false)
                OR COALESCE(bool_or(r.reason = $1), false)) AS urgent,
              COALESCE(MIN(r.created_at), cc.hidden_at) AS first_report_at
       FROM community_comments cc
       LEFT JOIN community_comment_reports r
         ON r.comment_id = cc.id
        AND (cc.restored_at IS NULL OR r.created_at > cc.restored_at)
       WHERE cc.hidden_at IS NOT NULL OR r.id IS NOT NULL
       GROUP BY cc.id
       ORDER BY urgent DESC, first_report_at ASC, cc.id ASC
       LIMIT 100`,
      [URGENT_REASON]
    );
    res.json({
      comments: result.rows.map((row) => ({
        id: row.id,
        content: row.content,
        created_at: row.created_at,
        hidden: row.hidden_at != null,
        hidden_at: row.hidden_at,
        hidden_reason: row.hidden_reason,
        hidden_reason_label: reasonLabel(row.hidden_reason),
        reports: row.reports,
        report_count: row.report_count,
        priority: row.urgent ? 'alta' : 'normal'
      }))
    });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: MOD_COMMENTS_UNAVAILABLE_MESSAGE });
    res.status(500).json({ error: MOD_SERVER_ERROR_MESSAGE });
  }
});

router.post('/admin/comments/:commentId/restore', auth, async (req, res) => {
  if (!ensureAdmin(req, res)) return;
  const commentId = parsePostId(req.params.commentId);
  if (!commentId) return res.status(404).json({ error: MOD_COMMENT_NOT_FOUND_MESSAGE });
  try {
    const outcome = await restoreLocked(
      'comment',
      'SELECT id FROM community_comments WHERE id = $1 FOR UPDATE',
      `UPDATE community_comments
       SET hidden_at = NULL, hidden_reason = NULL, restored_at = NOW()
       WHERE id = $1
         AND (hidden_at IS NOT NULL OR EXISTS (
           SELECT 1 FROM community_comment_reports r
           WHERE r.comment_id = community_comments.id
             AND (community_comments.restored_at IS NULL OR r.created_at > community_comments.restored_at)
         ))
         AND ($2::int IS NULL OR (
           SELECT COUNT(*) FROM community_comment_reports r
           WHERE r.comment_id = community_comments.id
             AND (community_comments.restored_at IS NULL OR r.created_at > community_comments.restored_at)
         ) <= $2::int)
       RETURNING id`,
      commentId, seenReports(req.body)
    );
    if (outcome === 'missing') return res.status(404).json({ error: MOD_COMMENT_NOT_FOUND_MESSAGE });
    if (outcome === 'nothing') return res.status(409).json({ error: MOD_COMMENT_NOTHING_PENDING_MESSAGE });
    res.json({ restored: true, comment_id: commentId });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: MOD_COMMENTS_UNAVAILABLE_MESSAGE });
    res.status(500).json({ error: MOD_SERVER_ERROR_MESSAGE });
  }
});

router.delete('/admin/comments/:commentId', auth, async (req, res) => {
  if (!ensureAdmin(req, res)) return;
  const commentId = parsePostId(req.params.commentId);
  if (!commentId) return res.status(404).json({ error: MOD_COMMENT_NOT_FOUND_MESSAGE });
  const rule = parseRule(req.body);
  if (!rule) return res.status(400).json(RULE_REQUIRED);
  try {
    const outcome = await deleteLocked('comment', commentId, rule);
    if (outcome === 'unavailable') return res.status(503).json(DECISIONS_UNAVAILABLE);
    if (outcome === 'missing') return res.status(404).json({ error: MOD_COMMENT_NOT_FOUND_MESSAGE });
    res.json({ deleted: true, comment_id: commentId });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: MOD_COMMENTS_UNAVAILABLE_MESSAGE });
    res.status(500).json({ error: MOD_SERVER_ERROR_MESSAGE });
  }
});

// ============================================
// PORTÃO 18+: daqui para baixo, tudo da comunidade (listar, sugerir, ver,
// entrar, publicar, denunciar, criar) exige login e 18+ confirmado.
// Sem a confirmação: 403 com code adult_confirmation_required.
// ============================================
router.use(adultGate);
router.param('slug', hiddenCommunityGate);

// ============================================
// LISTAR COMUNIDADES
// GET /api/communities
// ============================================
router.get('/', auth, async (req, res) => {
  const userId = req.user.userId;
  try {
    const result = await db.query(
      `SELECT c.*,
        CASE WHEN cm.user_id IS NOT NULL THEN true ELSE false END AS is_member,
        cm.rank AS my_rank,
        ${CATEGORY_PROGRESS_SELECT}
       FROM communities c
       LEFT JOIN community_members cm
         ON cm.community_id = c.id AND cm.user_id = $1
       WHERE (NOT ${hiddenSql('c')} OR cm.user_id IS NOT NULL OR c.created_by = $1)
         ${await andCreatorNotBlocked(db, 'c.created_by', '$1')}
       ORDER BY c.is_default DESC, c.member_count DESC`,
      [userId]
    );
    res.json(result.rows.map((row) => publicCommunity(row, userId)));
  } catch (err) {
    res.status(500).json({ error: 'Erro ao listar comunidades.' });
  }
});

// As rotas com prefixo fixo (/suggest, /smart-suggest) ficam antes de /:slug.
// Hoje /:slug só pega um pedaço do caminho, então elas já respondiam; a ordem
// deixa isso explícito e evita que uma rota /:slug/... nova as esconda.

// ============================================
// SUGESTÃO DE COMUNIDADE (IA)
// GET /api/communities/suggest/:category
// ============================================
router.get('/suggest/:category', auth, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT c.*, cm.rank AS my_rank
       FROM communities c
       LEFT JOIN community_members cm
         ON cm.community_id = c.id AND cm.user_id = $1
       WHERE c.category = $2
         AND NOT ${hiddenSql('c')}
         ${await andCreatorNotBlocked(db, 'c.created_by', '$1')}
       ORDER BY c.member_count DESC
       LIMIT 3`,
      [req.user.userId, req.params.category]
    );

    res.json({
      category: req.params.category,
      suggestions: result.rows.map((row) => publicCommunity(row, req.user.userId)),
      message: result.rows.length > 0
        ? `Encontrámos ${result.rows.length} comunidade(s) para o teu objetivo!`
        : 'Ainda não há comunidades nesta categoria. Sê o primeiro a criar uma!'
    });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao sugerir comunidades.' });
  }
});

// ============================================
// SUGESTÃO INTELIGENTE DE COMUNIDADE
// GET /api/communities/smart-suggest/:missionId
// Analisa desempenho e sugere comunidade a partir do dia 15
// ============================================
router.get('/smart-suggest/:missionId', auth, async (req, res) => {
  const userId = req.user.userId;

  try {
    // Buscar a missão
    const missionRes = await db.query(
      `SELECT * FROM missions WHERE id = $1 AND (user_id = $2 OR partner_id = $2)`,
      [req.params.missionId, userId]
    );
    const row = missionRes.rows[0];
    if (!row) return res.status(404).json({ error: 'Missão não encontrada.' });
    // A categoria da missão do rival não escolhe a sugestão.
    const mission = missionForViewer(row, userId);

    // Calcular dia atual
    const started   = new Date(row.started_at);
    const today     = new Date();
    const dayNumber = Math.floor((today - started) / (1000 * 60 * 60 * 24)) + 1;

    // Só sugerir a partir do dia 15
    if (dayNumber < 15) {
      return res.json({
        suggest: false,
        reason: 'too_early',
        day: dayNumber,
        message: `Ainda no dia ${dayNumber}. Sugestão disponível a partir do dia 15.`
      });
    }

    // Contar check-ins feitos até hoje
    const checkinRes = await db.query(
      `SELECT COUNT(*) as total FROM checkins
       WHERE mission_id = $1 AND user_id = $2 AND completed = true`,
      [mission.id, userId]
    );
    const checkinsDone = parseInt(checkinRes.rows[0].total);

    // Calcular consistência (% de dias feitos)
    const consistency = Math.round((checkinsDone / dayNumber) * 100);

    // Só sugerir se consistência >= 60%
    if (consistency < 60) {
      return res.json({
        suggest: false,
        reason: 'low_consistency',
        consistency,
        day: dayNumber,
        message: 'Mantém o ritmo para desbloquear a sugestão de comunidade!'
      });
    }

    // Buscar comunidade da categoria
    const commRes = await db.query(
      `SELECT c.*,
        CASE WHEN cm.user_id IS NOT NULL THEN true ELSE false END AS already_member
       FROM communities c
       LEFT JOIN community_members cm ON cm.community_id = c.id AND cm.user_id = $1
       WHERE c.category = $2
         AND NOT ${hiddenSql('c')}
         ${await andCreatorNotBlocked(db, 'c.created_by', '$1')}
       ORDER BY c.member_count DESC LIMIT 1`,
      [userId, mission.category ?? null]
    );

    const community = commRes.rows[0];
    if (!community) {
      return res.json({
        suggest: false,
        reason: 'no_community',
        message: 'Ainda não há comunidade para esta categoria.'
      });
    }

    // Já é membro — não sugerir
    if (community.already_member) {
      return res.json({
        suggest: false,
        reason: 'already_member',
        message: 'Já és membro desta comunidade!'
      });
    }

    res.json({
      suggest: true,
      day: dayNumber,
      consistency,
      checkins_done: checkinsDone,
      community: {
        id: community.id,
        name: community.name,
        slug: community.slug,
        icon: community.icon,
        description: community.description,
        member_count: community.member_count,
        cover_color: community.cover_color
      },
      message: `Estás a ir muito bem! ${consistency}% de consistência no dia ${dayNumber}.`
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erro ao gerar sugestão.' });
  }
});

// ============================================
// COMUNIDADES RECOMENDADAS PARA UMA MISSÃO (sem IA)
// GET /api/communities/recommended/:missionId
// As da mesma área da missão; primeiro as com o assunto parecido (busca
// simples por palavra no nome, na descrição e na categoria). Só a própria
// missão (dono ou parceiro); a de outra pessoa dá 404, sem dizer se existe.
// ============================================
router.get('/recommended/:missionId', auth, async (req, res) => {
  const userId = req.user.userId;
  const missionId = parsePostId(req.params.missionId);
  if (!missionId) return res.status(404).json({ error: RECOMMEND_NOT_FOUND_MESSAGE });
  try {
    const missionRes = await db.query(
      `SELECT id, user_id, mode, area, subject FROM missions
       WHERE id = $1 AND (user_id = $2 OR partner_id = $2)`,
      [missionId, userId]
    );
    // Na missão do rival, a área e o assunto não saem: responde como sem área.
    const mission = missionForViewer(missionRes.rows[0], userId);
    if (!mission) return res.status(404).json({ error: RECOMMEND_NOT_FOUND_MESSAGE });
    if (mission.area == null) {
      return res.json({ area: null, subject: mission.subject || null, communities: [], message: RECOMMEND_NO_AREA_MESSAGE });
    }

    const commRes = await db.query(
      `SELECT c.id, c.name, c.slug, c.description, c.category, c.icon, c.cover_color,
              c.is_default, c.member_count, c.area,
              CASE WHEN cm.user_id IS NOT NULL THEN true ELSE false END AS is_member
       FROM communities c
       LEFT JOIN community_members cm
         ON cm.community_id = c.id AND cm.user_id = $1
       WHERE c.area = $2
         AND NOT ${hiddenSql('c')}
         ${await andCreatorNotBlocked(db, 'c.created_by', '$1')}`,
      [userId, mission.area]
    );
    res.json({
      area: mission.area,
      area_label: areaLabel(mission.area),
      subject: mission.subject || null,
      communities: rankBySubject(mission.subject, commRes.rows).slice(0, RECOMMEND_LIMIT)
    });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: RECOMMEND_UNAVAILABLE_MESSAGE, code: 'unavailable' });
    res.status(500).json({ error: 'Erro ao recomendar comunidades.' });
  }
});

// ============================================
// MÉRITO E RANKING (PR D da comunidade; decisão de 27/11, títulos opção A)
// GET /api/communities/merit/me      → o meu mérito (só o próprio; não há
//                                      perfil dos outros)
// GET /api/communities/:slug/ranking → os 3 primeiros + a minha posição
// Contam só as missões pessoais de 30 dias concluídas (lib/merit.js).
// O ranking mostra só apelido, título, missões e dias na comunidade, e um
// código para denunciar ou bloquear (lib/reported-person.js); nunca id, e-mail
// ou outra coisa. Quem não é membro, ou não tem missão que
// conta, não entra.
// ============================================
router.get('/merit/me', auth, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT ${meritCountSql('u.id')} AS missions FROM users u WHERE u.id = $1`,
      [req.user.userId]
    );
    const missions = Number(result.rows[0]?.missions) || 0;
    res.json({
      missions,
      title: titleFor(missions),
      next: nextTitle(missions),
      rule: MERIT_RULE
    });
  } catch (err) {
    res.status(500).json({ error: MERIT_SERVER_ERROR_MESSAGE });
  }
});

// Os 3 primeiros + quem pede. Ordem: missões desc, entrada na comunidade
// asc, id do membro asc (determinística).
// Bloqueio (user_blocks, nos dois sentidos): quem está bloqueado com quem
// pede sai da lista ANTES da numeração. A posição é contada só entre as
// pessoas que quem pede pode ver: o top 3 é completado pelo seguinte e não
// fica buraco na numeração que denuncie o bloqueio. Por isso a posição de
// cada um é «a sua posição entre quem você vê», e pode mudar de pessoa para
// pessoa. Conta suspensa também sai antes da numeração, para todos.
// Falha fechada, como posts e comentários: erro ao conferir a
// tabela sobe (500); só «a tabela não existe» vale como sem bloqueio.
async function communityRanking(communityId, userId) {
  const semBloqueio = await andNotBlocked(db, 'cm.user_id', '$2');
  const result = await db.query(
    `WITH members AS (
       -- Uma contagem agregada para todos os membros (não uma subconsulta
       -- por linha).
       SELECT cm.id AS member_id, cm.user_id, cm.created_at AS joined_at, u.username,
              ${avatarSql('u')} AS avatar,
              COUNT(mm.id)::int AS missions
       FROM community_members cm
       JOIN users u ON u.id = cm.user_id AND NOT ${suspendedSql('u')}
       LEFT JOIN missions mm ON ${meritConditionSql('cm.user_id')}
       WHERE cm.community_id = $1
         ${semBloqueio}
       GROUP BY cm.id, cm.user_id, cm.created_at, u.username, ${avatarSql('u')}
     ), ordered AS (
       SELECT member_id, user_id, joined_at, username, avatar, missions,
              ROW_NUMBER() OVER (ORDER BY missions DESC, joined_at ASC, member_id ASC) AS position
       FROM members
       WHERE missions > 0
     )
     SELECT position::int AS position, member_id, username, avatar, missions,
            FLOOR(EXTRACT(EPOCH FROM (NOW()::timestamp - joined_at)) / 86400)::int AS days_in_community,
            (user_id = $2) AS is_me
     FROM ordered
     WHERE position <= $3 OR user_id = $2
     ORDER BY position`,
    [communityId, userId, RANKING_TOP]
  );
  const rows = result.rows.map((row) => ({
    position: Number(row.position),
    username: row.username,
    avatar: cleanAvatar(row.avatar),
    title: titleFor(row.missions),
    missions: Number(row.missions) || 0,
    days_in_community: Math.max(0, Number(row.days_in_community) || 0),
    is_me: row.is_me === true,
    // Para denunciar ou bloquear (POST /api/content-reports, from: 'ranking').
    ...(row.is_me === true ? {} : { person_ref: rankingRef(userId, row.member_id) })
  }));
  return {
    top: rows.filter((row) => row.position <= RANKING_TOP),
    me: rows.find((row) => row.is_me) || null,
    rule: MERIT_RULE
  };
}

router.get('/:slug/ranking', auth, async (req, res) => {
  try {
    const commRes = await db.query('SELECT id FROM communities WHERE slug = $1', [req.params.slug]);
    const community = commRes.rows[0];
    if (!community) return res.status(404).json({ error: 'Comunidade não encontrada.' });
    res.json(await communityRanking(community.id, req.user.userId));
  } catch (err) {
    res.status(500).json({ error: MERIT_SERVER_ERROR_MESSAGE });
  }
});

// ============================================
// VER COMUNIDADE
// GET /api/communities/:slug
// Ler é aberto (18+): os posts vêm para todos, com ou sem missão.
// ============================================
router.get('/:slug', auth, async (req, res) => {
  const userId = req.user.userId;
  try {
    const commRes = await db.query(
      `SELECT c.*,
        CASE WHEN cm.user_id IS NOT NULL THEN true ELSE false END AS is_member,
        cm.rank AS my_rank,
        ${CATEGORY_PROGRESS_SELECT}
       FROM communities c
       LEFT JOIN community_members cm
         ON cm.community_id = c.id AND cm.user_id = $1
       WHERE c.slug = $2`,
      [userId, req.params.slug]
    );

    const community = commRes.rows[0];
    if (!community) return res.status(404).json({ error: 'Comunidade não encontrada.' });
    const access = getCommunityAccess(community, await checkPostAccess(userId, community, deviceTimezoneFromRequest(req)));

    // Ranking: os 3 primeiros + quem pede (antes eram os 10 primeiros, com
    // a patente antiga e os dias, gravados na entrada e já velhos).
    const ranking = await communityRanking(community.id, userId);

    // Posts recentes. Post escondido por denúncias some para todos, menos
    // para o autor, que o vê com hidden: true e o motivo. As colunas da
    // migração 005 são lidas por to_jsonb: antes dela, tudo sai visível,
    // como antes, sem quebrar a página.
    let posts = [];
    if (access.can_read_forum) {
      const postsRes = await db.query(
        `SELECT cp.id, cp.community_id, cp.user_id, cp.content, cp.created_at,
                u.username, ${avatarSql('u')} AS avatar,
                (to_jsonb(cp) ->> 'hidden_at') IS NOT NULL AS hidden,
                CASE WHEN cp.user_id = $2 THEN to_jsonb(cp) ->> 'hidden_reason' END AS hidden_reason,
                ${meritCountSql('cp.user_id')} AS author_missions
         FROM community_posts cp
         JOIN users u ON cp.user_id = u.id
         WHERE cp.community_id = $1
           AND ((to_jsonb(cp) ->> 'hidden_at') IS NULL OR cp.user_id = $2)
           ${await andNotBlocked(db, 'cp.user_id', '$2')}
         ORDER BY cp.created_at DESC
         LIMIT 20`,
        [community.id, userId]
      );
      // O título do autor (PR D): só o nome e o nível, calculados na leitura.
      posts = postsRes.rows.map((row) => withAuthorTitle(row, userId)).map((post) => {
        if (!post.hidden) {
          const { hidden_reason: _, ...visible } = post;
          return visible;
        }
        return {
          ...post,
          hidden_reason_label: reasonLabel(post.hidden_reason),
          hidden_message: hiddenMessage(post.hidden_reason)
        };
      });
    }

    res.json({
      community: publicCommunity(community, userId),
      ranking,
      posts,
      access,
      // Quanto falta para participar (7 dias na área). Igual a access.participation.
      participation: access.participation
    });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao obter comunidade.' });
  }
});

// ============================================
// APOIOS, DESTAQUES E LISTA POR CURSOR (PR C da comunidade, migração 015)
// GET    /api/communities/:slug/posts?cursor=…             → página de posts
// GET    /api/communities/:slug/highlights                 → até 3 da semana
// POST   /api/communities/:slug/posts/:postId/support      → apoiar
// DELETE /api/communities/:slug/posts/:postId/support      → tirar o apoio
// Ler é aberto (18+). Apoiar: 18+, post visível, não o próprio, 1 por pessoa
// (UNIQUE). Só o total aparece; ninguém vê quem apoiou. Apoiar não dá moeda.
// Antes da 015: 503 calmo (a página GET /:slug continua funcionando).
// ============================================

// O dia de hoje está cumprido? (lib/community-feed.js). Qualquer falha:
// não cumprido, e a lista fica com o botão «Ver anteriores».
async function loadDayDone(userId, deviceTimezone = null) {
  try {
    const clockRes = await db.query(
      `SELECT to_char(reminder_time, 'HH24:MI') AS reminder_time, timezone
       FROM users WHERE id = $1`,
      [userId]
    );
    // Só as missões da pessoa: o dia livre do rival não libera a rolagem.
    const missionsRes = await db.query(
      `SELECT m.* FROM missions m
       WHERE ${ownOrDuoMissionSql('$1', 'm')}
         AND m.status = 'active'`,
      [userId]
    );
    const missions = missionsRes.rows;
    if (!missions.length) return false;
    const doneRes = await db.query(
      `SELECT mission_id, day_number FROM checkins
       WHERE user_id = $1 AND completed = true AND mission_id = ANY($2::int[])`,
      [userId, missions.map((m) => Number(m.id))]
    );
    const doneDays = new Map();
    for (const row of doneRes.rows) {
      const key = Number(row.mission_id);
      if (!doneDays.has(key)) doneDays.set(key, new Set());
      doneDays.get(key).add(Number(row.day_number));
    }
    return dayDone(missions, clockRes.rows[0] || {}, doneDays, new Date(), deviceTimezone);
  } catch (err) {
    return false;
  }
}

// Título do autor (PR D): só o nome e o nível. O user_id fica no servidor;
// a resposta leva is_mine no lugar dele.
function withAuthorTitle({ author_missions: authorMissions, user_id, ...row }, userId) {
  const out = { ...row, author_title: titleFor(authorMissions), is_mine: isMine(user_id, userId) };
  if (Object.prototype.hasOwnProperty.call(row, 'avatar')) out.avatar = cleanAvatar(row.avatar);
  return out;
}

function visiblePost(post, userId) {
  const { cursor_time: _, ...rest } = withAuthorTitle(post, userId);
  if (!rest.hidden) {
    const { hidden_reason: __, ...visible } = rest;
    return visible;
  }
  return {
    ...rest,
    hidden_reason_label: reasonLabel(rest.hidden_reason),
    hidden_message: hiddenMessage(rest.hidden_reason)
  };
}

router.get('/:slug/posts', auth, async (req, res) => {
  const userId = req.user.userId;
  let cursor = null;
  if (req.query.cursor !== undefined) {
    cursor = decodeCursor(req.query.cursor);
    if (!cursor) return res.status(400).json({ error: FEED_CURSOR_MESSAGE, code: 'invalid_cursor' });
  }
  try {
    const commRes = await db.query('SELECT id, slug FROM communities WHERE slug = $1', [req.params.slug]);
    const community = commRes.rows[0];
    if (!community) return res.status(404).json({ error: 'Comunidade não encontrada.' });

    const continuous = await loadDayDone(userId, deviceTimezoneFromRequest(req));
    const pageSize = continuous ? CONTINUOUS_PAGE_SIZE : PAGE_SIZE;
    const postsRes = await db.query(
      `SELECT cp.id, cp.community_id, cp.user_id, cp.content, cp.created_at,
              cp.created_at::text AS cursor_time, u.username, ${avatarSql('u')} AS avatar,
              (to_jsonb(cp) ->> 'hidden_at') IS NOT NULL AS hidden,
              CASE WHEN cp.user_id = $2 THEN to_jsonb(cp) ->> 'hidden_reason' END AS hidden_reason,
              (SELECT COUNT(*)::int FROM community_post_supports s WHERE s.post_id = cp.id) AS supports,
              EXISTS (
                SELECT 1 FROM community_post_supports s2
                WHERE s2.post_id = cp.id AND s2.user_id = $2
              ) AS supported_by_me,
              ${meritCountSql('cp.user_id')} AS author_missions
       FROM community_posts cp
       JOIN users u ON cp.user_id = u.id
       WHERE cp.community_id = $1
         AND ((to_jsonb(cp) ->> 'hidden_at') IS NULL OR cp.user_id = $2)
         ${await andNotBlocked(db, 'cp.user_id', '$2')}
         AND ($3::timestamp IS NULL OR (cp.created_at, cp.id) < ($3::timestamp, $4::int))
       ORDER BY cp.created_at DESC, cp.id DESC
       LIMIT $5`,
      [community.id, userId, cursor ? cursor.createdAt : null, cursor ? cursor.id : null, pageSize + 1]
    );
    const rows = postsRes.rows.slice(0, pageSize);
    const last = rows[rows.length - 1];
    const nextCursor = postsRes.rows.length > pageSize && last ? encodeCursor(last.cursor_time, last.id) : null;
    res.json({
      posts: rows.map((post) => visiblePost(post, userId)),
      next_cursor: nextCursor,
      page_size: pageSize,
      continuous_scroll: continuous,
      scroll_hint: continuous ? null : FEED_SCROLL_HINT
    });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: FEED_UNAVAILABLE_MESSAGE, code: 'unavailable' });
    res.status(500).json({ error: SUPPORT_SERVER_ERROR_MESSAGE });
  }
});

router.get('/:slug/highlights', auth, async (req, res) => {
  const userId = req.user.userId;
  try {
    const commRes = await db.query('SELECT id, slug FROM communities WHERE slug = $1', [req.params.slug]);
    const community = commRes.rows[0];
    if (!community) return res.status(404).json({ error: 'Comunidade não encontrada.' });
    // Post escondido não entra, nem para o autor. Nem o de conta suspensa: ele
    // continua na lista de posts, mas não é destaque. Só apoios dos últimos 7 dias.
    const result = await db.query(
      `SELECT cp.id, cp.community_id, cp.user_id, cp.content, cp.created_at, u.username,
              ${avatarSql('u')} AS avatar,
              COUNT(s.id)::int AS week_supports,
              (SELECT COUNT(*)::int FROM community_post_supports s3 WHERE s3.post_id = cp.id) AS supports,
              EXISTS (
                SELECT 1 FROM community_post_supports s2
                WHERE s2.post_id = cp.id AND s2.user_id = $2
              ) AS supported_by_me,
              ${meritCountSql('cp.user_id')} AS author_missions
       FROM community_posts cp
       JOIN users u ON cp.user_id = u.id
       JOIN community_post_supports s
         ON s.post_id = cp.id AND s.created_at > NOW() - ($3::int * INTERVAL '1 day')
       WHERE cp.community_id = $1
         AND NOT ${suspendedSql('u')}
         AND (to_jsonb(cp) ->> 'hidden_at') IS NULL
         ${await andNotBlocked(db, 'cp.user_id', '$2')}
       GROUP BY cp.id, u.username, ${avatarSql('u')}
       ORDER BY week_supports DESC, cp.created_at DESC, cp.id DESC
       LIMIT $4`,
      [community.id, userId, HIGHLIGHTS_DAYS, HIGHLIGHTS_MAX]
    );
    res.json({ highlights: result.rows.map((row) => withAuthorTitle(row, userId)), days: HIGHLIGHTS_DAYS, max: HIGHLIGHTS_MAX });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: FEED_UNAVAILABLE_MESSAGE, code: 'unavailable' });
    res.status(500).json({ error: SUPPORT_SERVER_ERROR_MESSAGE });
  }
});

// Post que pode receber apoio: existe, é desta comunidade e não está escondido.
async function supportTarget(req, res) {
  const postId = parsePostId(req.params.postId);
  if (!postId) {
    res.status(404).json({ error: REPORT_POST_NOT_FOUND_MESSAGE });
    return null;
  }
  const commRes = await db.query('SELECT id, slug, area FROM communities WHERE slug = $1', [req.params.slug]);
  const community = commRes.rows[0];
  if (!community) {
    res.status(404).json({ error: 'Comunidade não encontrada.' });
    return null;
  }
  if (isReadOnlyCommunity(community.slug)) {
    res.status(403).json({ error: READ_ONLY_MESSAGE, code: 'read_only' });
    return null;
  }
  const postRes = await db.query(
    `SELECT cp.id, cp.user_id, (to_jsonb(cp) ->> 'hidden_at') IS NOT NULL AS hidden
     FROM community_posts cp
     WHERE cp.id = $1 AND cp.community_id = $2`,
    [postId, community.id]
  );
  const post = postRes.rows[0];
  // Bloqueio (qualquer sentido): o post não existe para quem pede.
  if (!post || post.hidden || await blockedEitherWay(db, req.user.userId, post.user_id)) {
    res.status(404).json({ error: REPORT_POST_NOT_FOUND_MESSAGE });
    return null;
  }
  return { ...post, community };
}

async function supportTotal(postId) {
  const result = await db.query(
    'SELECT COUNT(*)::int AS total FROM community_post_supports WHERE post_id = $1',
    [postId]
  );
  return Number(result.rows[0]?.total) || 0;
}

router.post('/:slug/posts/:postId/support', auth, async (req, res) => {
  if (await denySuspended(req, res)) return;
  const userId = req.user.userId;
  try {
    const post = await supportTarget(req, res);
    if (!post) return;
    if (Number(post.user_id) === Number(userId)) {
      return res.status(403).json({ error: SUPPORT_OWN_POST_MESSAGE, code: 'own_post' });
    }
    // Apoiar é participar: 7 dias na área (decisão de 30/11). Tirar o
    // próprio apoio (DELETE) continua livre.
    const refusal = await participationRefusal(userId, post.community, deviceTimezoneFromRequest(req));
    if (refusal) return res.status(refusal.status).json(refusal.body);
    // UNIQUE (post_id, user_id): dois pedidos ao mesmo tempo gravam um só.
    const inserted = await db.query(
      `INSERT INTO community_post_supports (post_id, user_id)
       VALUES ($1, $2)
       ON CONFLICT (post_id, user_id) DO NOTHING
       RETURNING id`,
      [post.id, userId]
    );
    const supports = await supportTotal(post.id);
    if (inserted.rowCount !== 1) {
      return res.status(409).json({ error: SUPPORT_DUPLICATE_MESSAGE, code: 'already_supported', supported: true, supports });
    }
    res.status(201).json({ supported: true, supports });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: SUPPORT_UNAVAILABLE_MESSAGE, code: 'unavailable' });
    res.status(500).json({ error: SUPPORT_SERVER_ERROR_MESSAGE });
  }
});

router.delete('/:slug/posts/:postId/support', auth, async (req, res) => {
  const userId = req.user.userId;
  try {
    const post = await supportTarget(req, res);
    if (!post) return;
    const removed = await db.query(
      'DELETE FROM community_post_supports WHERE post_id = $1 AND user_id = $2 RETURNING id',
      [post.id, userId]
    );
    const supports = await supportTotal(post.id);
    res.json({ supported: false, removed: removed.rowCount === 1, supports });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: SUPPORT_UNAVAILABLE_MESSAGE, code: 'unavailable' });
    res.status(500).json({ error: SUPPORT_SERVER_ERROR_MESSAGE });
  }
});

// ============================================
// ENTRAR NUMA COMUNIDADE
// POST /api/communities/:slug/join
// ============================================
router.post('/:slug/join', auth, async (req, res) => {
  if (await denySuspended(req, res)) return;
  const userId = req.user.userId;

  try {
    const commRes = await db.query(
      'SELECT * FROM communities WHERE slug = $1',
      [req.params.slug]
    );
    const community = commRes.rows[0];
    if (!community) return res.status(404).json({ error: 'Comunidade não encontrada.' });

    // Entrar como membro é participar: 7 dias cumpridos numa missão da área
    // (decisão de 30/11). Quem já era membro continua (nada é apagado) e
    // recebe already_member, como antes.
    const refusal = await participationRefusal(userId, community, deviceTimezoneFromRequest(req));
    if (refusal) {
      const memberRes = await db.query(
        'SELECT * FROM community_members WHERE community_id = $1 AND user_id = $2',
        [community.id, userId]
      );
      if (!memberRes.rows[0]) return res.status(refusal.status).json(refusal.body);
    }

    // Título novo (lib/merit, PR 44): todas as missões pessoais de 30 dias
    // concluídas. Antes: a patente antiga (recruta…lenda) por categoria.
    const missionsRes = await db.query(
      `SELECT ${meritCountSql('u.id')} AS missions FROM users u WHERE u.id = $1`,
      [userId]
    );
    const missionsDone = Number(missionsRes.rows[0]?.missions) || 0;
    const title = titleFor(missionsDone);
    // A coluna antiga rank (NOT NULL) guarda o nome do título, ou '' sem título.
    const rank = title ? title.name : '';

    // Adicionar membro. Se a pessoa já era membro, o ON CONFLICT não grava
    // nada (rowCount 0) e o contador não sobe. A chave única
    // (community_id, user_id) garante isso mesmo com dois pedidos ao mesmo tempo.
    const memberInsert = await db.query(
      `INSERT INTO community_members (community_id, user_id, rank, missions_done)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (community_id, user_id) DO NOTHING
       RETURNING id`,
      [community.id, userId, rank, missionsDone]
    );
    const joinedNow = memberInsert.rowCount === 1;

    if (joinedNow) {
      await db.query(
        'UPDATE communities SET member_count = member_count + 1 WHERE id = $1',
        [community.id]
      );
    }

    res.json({
      success: true,
      already_member: !joinedNow,
      title,
      missions_done: missionsDone,
      // rank: OBSOLETO (compatibilidade); use title.
      rank: title ? title.name : null,
      message: `Você entrou na comunidade ${community.name}.`
    });

  } catch (err) {
    res.status(500).json({ error: 'Erro ao entrar na comunidade.' });
  }
});

// ============================================
// SAIR DA COMUNIDADE
// DELETE /api/communities/:slug/members/me
// O id vem do token: ninguém tira outra pessoa. Os posts ficam onde estão.
// Quem criou a comunidade não sai enquanto for a pessoa responsável.
// ============================================
router.delete('/:slug/members/me', auth, async (req, res) => {
  const userId = req.user.userId;
  let client;
  try {
    client = await db.connect();
    await client.query('BEGIN');

    const commRes = await client.query(
      'SELECT id, created_by FROM communities WHERE slug = $1',
      [req.params.slug]
    );
    const community = commRes.rows[0];
    if (!community) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Comunidade não encontrada.' });
    }

    if (community.created_by != null && Number(community.created_by) === Number(userId)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: LEAVE_OWNER_MESSAGE, code: 'owner' });
    }

    const memberRes = await client.query(
      'SELECT id FROM community_members WHERE community_id = $1 AND user_id = $2',
      [community.id, userId]
    );
    if (!memberRes.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: LEAVE_NOT_MEMBER_MESSAGE, code: 'not_member' });
    }

    // Sai também da maratona desta comunidade. Os dias já marcados ficam:
    // continuam contando no total do grupo.
    await client.query(
      `DELETE FROM community_mission_participants
       WHERE user_id = $1
         AND community_mission_id IN (
           SELECT id FROM community_missions WHERE community_id = $2
         )`,
      [userId, community.id]
    );

    const removed = await client.query(
      'DELETE FROM community_members WHERE community_id = $1 AND user_id = $2',
      [community.id, userId]
    );
    if (removed.rowCount === 1) {
      await client.query(
        'UPDATE communities SET member_count = GREATEST(member_count - 1, 0) WHERE id = $1',
        [community.id]
      );
    }

    await client.query('COMMIT');
    res.json({ success: true, left: true, removed: removed.rowCount === 1 });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* já desfeito */ }
    }
    res.status(500).json({ error: LEAVE_SERVER_ERROR_MESSAGE });
  } finally {
    if (client) client.release();
  }
});

// ============================================
// PUBLICAR POST NO FÓRUM
// POST /api/communities/:slug/posts
// Body: { content }
//
// Ordem: filtro de crise → texto válido e até 280 caracteres → 18+
// confirmado → comunidade → 7 dias cumpridos numa missão da área (decisão
// de 30/11; antes, missão ATIVA da área) → membro → limite de posts
// por pessoa em 24 horas → grava.
// ============================================
router.post('/:slug/posts', auth, async (req, res) => {
  const userId = req.user.userId;
  const content = req.body?.content;

  // Filtro de crise antes de tudo, o mesmo do check-in. Se dispara, o post
  // não é gravado, o texto não vai para log nem para a IA, e a resposta
  // leva crisis + crisis_level para o site abrir a tela de ajuda.
  // Lista de transtorno alimentar: a resposta leva também crisis_kind; o
  // AVISO CALMO não publica, não é crise (crisis: false) e só leva o código.
  // Texto enorme: o 400 de «longo demais» antes de qualquer filtro.
  if (tooLongToFilter(content)) return res.status(400).json({ error: POST_TOO_LONG_MESSAGE });
  const crisisCheck = typeof content === 'string' ? checkCommunityText(content) : null;
  // Só crise de verdade pausa os avisos; o aviso calmo de alimentação não (Isaac, 22/12).
  if (crisisCheck && crisisCheck.level !== 'aviso') await pausarAvisosPorCrise(db, req.user.userId);
  if (crisisCheck && crisisCheck.level === 'aviso') {
    return res.status(200).json({ posted: false, ...noticeResponseFields() });
  }
  if (crisisCheck) {
    return res.status(200).json({
      posted: false,
      ...crisisResponseFields(crisisCheck),
      message: POST_CRISIS_MESSAGE
    });
  }
  if (await denySuspended(req, res)) return;

  if (content != null && typeof content !== 'string') {
    return res.status(400).json({ error: POST_NOT_TEXT_MESSAGE });
  }
  const text = (content || '').trim();
  if (!text) {
    return res.status(400).json({ error: POST_EMPTY_MESSAGE });
  }
  if (noteLength(text) > POST_MAX_CHARS) {
    return res.status(400).json({ error: POST_TOO_LONG_MESSAGE });
  }

  let client;
  try {
    const commRes = await db.query(
      'SELECT * FROM communities WHERE slug = $1',
      [req.params.slug]
    );
    const community = commRes.rows[0];
    if (!community) return res.status(404).json({ error: 'Comunidade não encontrada.' });

    // Escondida (migração 035): quem está dentro lê, mas não publica.
    if (community.hidden_at) return res.status(403).json(pausedBody());

    // 7 dias cumpridos numa missão da área (decisão de 30/11). Vem antes de
    // «ser membro»: quem não tem os 7 dias nem consegue entrar, então a
    // resposta útil é quanto falta. Antes da 013: 503 calmo, nada gravado.
    const post = await checkPostAccess(userId, community, deviceTimezoneFromRequest(req));
    if (post.unavailable) {
      return res.status(503).json({ error: POST_AREAS_UNAVAILABLE_MESSAGE, code: 'unavailable' });
    }
    if (!post.ok) {
      return res.status(403).json({ ...post.body, community_area: community.area || null });
    }

    // Verificar se é membro
    const memberRes = await db.query(
      'SELECT * FROM community_members WHERE community_id = $1 AND user_id = $2',
      [community.id, userId]
    );
    if (!memberRes.rows[0]) {
      return res.status(403).json({ error: POST_NOT_MEMBER_MESSAGE });
    }

    // Limite de posts: contar e gravar na mesma transação, com a linha da
    // pessoa travada, para dois pedidos ao mesmo tempo não passarem do limite.
    client = await db.connect();
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (await denySuspended(req, res, client)) return;
    const countRes = await client.query(
      `SELECT COUNT(*) AS total FROM community_posts
       WHERE user_id = $1
         AND created_at > NOW() - INTERVAL '24 hours'`,
      [userId]
    );
    if (parseInt(countRes.rows[0].total) >= POSTS_PER_DAY) {
      await client.query('ROLLBACK');
      return res.status(429).json({
        error: POST_RATE_LIMIT_MESSAGE,
        limit: POSTS_PER_DAY
      });
    }

    const result = await client.query(
      `INSERT INTO community_posts (community_id, user_id, content)
       VALUES ($1, $2, $3) RETURNING *`,
      [community.id, userId, text]
    );
    await client.query('COMMIT');

    const { user_id: _autor, ...postCriado } = result.rows[0];
    res.status(201).json({ post: { ...postCriado, is_mine: true } });

  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    }
    // Sem log do erro aqui: nada do pedido (nem o texto do post) vai para o console.
    res.status(500).json({ error: POST_SERVER_ERROR_MESSAGE });
  } finally {
    if (client) client.release();
  }
});

// ============================================
// DENUNCIAR UM POST
// POST /api/communities/:slug/posts/:postId/report
// Body: { reason, details? }
//
// Ordem: filtro de crise no comentário → id e motivo válidos → comentário até
// 280 caracteres → 18+ confirmado → comunidade → membro → (transação, com o post travado)
// post desta comunidade → não é o autor → uma vez por pessoa → conta as
// denúncias desde a última restauração → esconde com 3 pessoas, ou já na
// 1.ª denúncia "perigoso" (lib/post-reports.js, shouldHide).
//
// Crise no comentário: a denúncia vale (o post pode ser perigoso), mas o
// comentário não é gravado nem logado, e a resposta leva crisis + crisis_level.
// Se a denúncia for recusada por outro motivo, a pessoa vê a ajuda do mesmo jeito.
// ============================================
router.post('/:slug/posts/:postId/report', auth, async (req, res) => {
  const userId = req.user.userId;
  const { reason, details } = req.body || {};

  // Texto enorme: o 400 de «longo demais» antes de qualquer filtro.
  if (tooLongToFilter(details)) return res.status(400).json({ error: REPORT_DETAILS_TOO_LONG_MESSAGE });
  const crisisLevel = typeof details === 'string' ? classifyNote(details) : null;
  const refuse = (status, payload) => {
    if (crisisLevel) {
      return res.status(200).json({
        reported: false,
        crisis: true,
        crisis_level: crisisLevel,
        message: REPORT_CRISIS_NOT_SENT_MESSAGE
      });
    }
    return res.status(status).json(payload);
  };

  const postId = parsePostId(req.params.postId);
  if (!postId) return refuse(404, { error: REPORT_POST_NOT_FOUND_MESSAGE });
  if (!isValidReason(reason)) return refuse(400, { error: REPORT_REASON_MESSAGE });

  let cleanDetails = null;
  if (!crisisLevel && details != null) {
    if (typeof details !== 'string') return refuse(400, { error: REPORT_DETAILS_NOT_TEXT_MESSAGE });
    const text = details.trim();
    if (noteLength(text) > NOTE_MAX_CHARS) {
      return refuse(400, { error: REPORT_DETAILS_TOO_LONG_MESSAGE });
    }
    cleanDetails = text || null;
  }

  let client;
  try {
    // O portão 18+ já barrou antes; esta conferência é uma segunda trava
    // antes de gravar a denúncia.
    if (!(await hasAdultConfirmation(userId))) {
      return refuse(403, adultRequiredBody());
    }

    const commRes = await db.query(
      'SELECT * FROM communities WHERE slug = $1',
      [req.params.slug]
    );
    const community = commRes.rows[0];
    if (!community) return refuse(404, { error: 'Comunidade não encontrada.' });

    // Denunciar (decisão de 01/12, «Sim nas 3»): ABERTO a toda conta 18+,
    // sem ser membro e sem os 7 dias, para ninguém ficar sem como avisar de
    // um post ruim. A de quem ainda não participa não esconde sozinha: vai
    // para a fila do admin (countingReportRows). Com a constante em true,
    // pediria os 7 dias da área (lib/community-participation.js).
    if (participationRules.REPORT_NEEDS_PARTICIPATION) {
      const refusal = await participationRefusal(userId, community, deviceTimezoneFromRequest(req));
      if (refusal) return refuse(refusal.status, refusal.body);
    }

    client = await db.connect();
    await client.query('BEGIN');

    // Trava a pessoa primeiro (a cota de "perigoso" não passa de 3 com
    // pedidos ao mesmo tempo) e depois o post. Sempre nessa ordem, como na
    // rota de posts, que só trava a pessoa.
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);

    // Trava o post: duas denúncias ao mesmo tempo não passam do número
    // sem esconder, nem escondem duas vezes.
    const postRes = await client.query(
      `SELECT id, user_id, created_at, hidden_at, restored_at
       FROM community_posts
       WHERE id = $1 AND community_id = $2
       FOR UPDATE`,
      [postId, community.id]
    );
    const post = postRes.rows[0];
    if (!post) {
      await client.query('ROLLBACK');
      return refuse(404, { error: REPORT_POST_NOT_FOUND_MESSAGE });
    }
    if (post.user_id === userId) {
      await client.query('ROLLBACK');
      return refuse(400, { error: REPORT_OWN_POST_MESSAGE });
    }

    // "perigoso" esconde sozinho só dentro da cota de 3 por pessoa em 24
    // horas. Fora da cota, a denúncia vale como comum (entra nas 3 pessoas).
    // Quem ainda não participa (sem os 7 dias): a denúncia vale, mas não
    // esconde sozinha nem usa a cota do «perigoso».
    const participates = await reporterParticipates(userId, community, client);
    let fastTrack = false;
    if (reason === URGENT_REASON && participates) {
      const quotaRes = await client.query(
        `SELECT COUNT(*) AS total
         FROM community_post_reports
         WHERE reporter_id = $1
           AND fast_track = true
           AND created_at > NOW() - INTERVAL '24 hours'`,
        [userId]
      );
      fastTrack = parseInt(quotaRes.rows[0].total) < FAST_TRACK_PER_DAY;
    }

    // created_at é a hora real, depois da trava (NOW() seria o começo da
    // transação, que pode ser anterior a uma restauração já concluída).
    const insertRes = await client.query(
      `INSERT INTO community_post_reports (post_id, reporter_id, reason, details, fast_track, created_at)
       VALUES ($1, $2, $3, $4, $5, clock_timestamp())
       ON CONFLICT (post_id, reporter_id) DO NOTHING
       RETURNING id`,
      [postId, userId, reason, cleanDetails, fastTrack]
    );
    if (insertRes.rowCount !== 1) {
      await client.query('ROLLBACK');
      return refuse(409, { error: REPORT_DUPLICATE_MESSAGE, already_reported: true });
    }

    if (!post.hidden_at) {
      const since = post.restored_at || null;
      const countRes = await client.query(
        `SELECT reporter_id, reason, fast_track, COUNT(*) AS total
         FROM community_post_reports
         WHERE post_id = $1
           AND ($2::timestamptz IS NULL OR created_at > $2::timestamptz)
         GROUP BY reporter_id, reason, fast_track`,
        [postId, since]
      );
      const counted = await countingReportRows(countRes.rows, community, client, [[Number(userId), participates]]);
      if (shouldHide(counted)) {
        const hiddenReason = pickHiddenReason(counted);
        await client.query(
          `UPDATE community_posts
           SET hidden_at = NOW(), hidden_reason = $2
           WHERE id = $1 AND hidden_at IS NULL`,
          [postId, hiddenReason]
        );
        await recordAutomaticHide(client, {
          userId: post.user_id, kind: 'post', itemId: postId, itemDate: post.created_at, reason: hiddenReason
        });
        // Marca as denúncias que contaram, para o alerta do admin.
        await client.query(
          `UPDATE community_post_reports
           SET hid_post_at = NOW()
           WHERE post_id = $1
             AND ($2::timestamptz IS NULL OR created_at > $2::timestamptz)
             AND reporter_id = ANY($3::int[])`,
          [postId, since, counted.map((r) => Number(r.reporter_id))]
        );
      }
    }

    await client.query('COMMIT');
    noticeReportAfterResponse(reason);
    noticeDecisionsAfterResponse();

    if (crisisLevel) {
      return res.status(201).json({
        reported: true,
        crisis: true,
        crisis_level: crisisLevel,
        message: REPORT_CRISIS_SAVED_MESSAGE
      });
    }
    res.status(201).json({ reported: true, message: REPORT_DONE_MESSAGE });

  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    }
    // Sem log: nada do pedido (nem o comentário) vai para o console.
    if (isMissingSchema(err)) return refuse(503, { error: REPORT_UNAVAILABLE_MESSAGE });
    refuse(500, { error: REPORT_SERVER_ERROR_MESSAGE });
  } finally {
    if (client) client.release();
  }
});

// ============================================
// COMENTÁRIOS NOS POSTS (migração 018)
// GET    /api/communities/:slug/posts/:postId/comments               → lista
// POST   /api/communities/:slug/posts/:postId/comments               → escreve
// POST   /api/communities/:slug/posts/:postId/comments/:commentId/report
// POST   /api/communities/:slug/posts/:postId/comments/:commentId/support
// DELETE /api/communities/:slug/posts/:postId/comments/:commentId/support
//
// Ler é aberto (18+), como o feed. Escrever exige membro, comunidade não
// só de leitura e 7 dias cumpridos numa missão da área (a mesma porta de
// publicar, 30/11). Apoiar pede os 7 dias; denunciar, por ora, não. A crise
// vem antes de tudo e nunca grava nem loga o texto. Cota de 10 comentários
// em 24 horas por pessoa, contada e gravada na mesma transação.
// Denúncia e esconder seguem as regras dos posts: 3 pessoas, ou 1 "perigoso"
// dentro da cota de 3 por dia; apoio é 1 por pessoa, só o total aparece.
// Antes da 018: 503 calmo, sem quebrar o resto da tela.
// ============================================

function commentHiddenMessage(code) {
  const label = reasonLabel(code);
  const motivo = label ? ` Motivo mais citado: ${label.toLowerCase()}.` : '';
  return `Seu comentário foi escondido depois de algumas denúncias.${motivo} Ele não foi apagado: a equipe do Nexus vai conferir.`;
}

// O autor vê o próprio comentário escondido com o motivo; os outros não veem.
// Nenhuma resposta leva user_id: a tela só recebe is_mine.
function visibleComment(row, userId) {
  const { user_id, hidden_reason, ...rest } = row;
  const visivel = { ...rest, is_mine: isMine(user_id, userId) };
  if (Object.prototype.hasOwnProperty.call(rest, 'avatar')) visivel.avatar = cleanAvatar(rest.avatar);
  if (!visivel.hidden) return visivel;
  return {
    ...visivel,
    hidden_reason_label: reasonLabel(hidden_reason),
    hidden_message: commentHiddenMessage(hidden_reason)
  };
}

// Post que pode receber comentários: existe, é desta comunidade e não está
// escondido. Responde 404 genérico para não mostrar post alheio.
async function commentPostTarget(req, res) {
  const postId = parsePostId(req.params.postId);
  if (!postId) {
    res.status(404).json({ error: COMMENT_POST_NOT_FOUND_MESSAGE });
    return null;
  }
  const commRes = await db.query('SELECT * FROM communities WHERE slug = $1', [req.params.slug]);
  const community = commRes.rows[0];
  if (!community) {
    res.status(404).json({ error: 'Comunidade não encontrada.' });
    return null;
  }
  const postRes = await db.query(
    `SELECT cp.id, cp.user_id, (to_jsonb(cp) ->> 'hidden_at') IS NOT NULL AS hidden
     FROM community_posts cp
     WHERE cp.id = $1 AND cp.community_id = $2`,
    [postId, community.id]
  );
  const post = postRes.rows[0];
  // Bloqueio (qualquer sentido): o post por link some, e não dá para comentar.
  if (!post || post.hidden || await blockedEitherWay(db, req.user.userId, post.user_id)) {
    res.status(404).json({ error: COMMENT_POST_NOT_FOUND_MESSAGE });
    return null;
  }
  return { community, post };
}

router.get('/:slug/posts/:postId/comments', auth, async (req, res) => {
  try {
    const target = await commentPostTarget(req, res);
    if (!target) return;
    const result = await db.query(
      `SELECT cc.id, cc.post_id, cc.content, cc.created_at, cc.user_id, u.username,
              ${avatarSql('u')} AS avatar,
              (to_jsonb(cc) ->> 'hidden_at') IS NOT NULL AS hidden,
              CASE WHEN cc.user_id = $2 THEN to_jsonb(cc) ->> 'hidden_reason' END AS hidden_reason,
              (SELECT COUNT(*)::int FROM community_comment_supports s WHERE s.comment_id = cc.id) AS supports,
              EXISTS (
                SELECT 1 FROM community_comment_supports s2
                WHERE s2.comment_id = cc.id AND s2.user_id = $2
              ) AS supported_by_me
       FROM community_comments cc
       JOIN users u ON cc.user_id = u.id
       WHERE cc.post_id = $1
         AND ((to_jsonb(cc) ->> 'hidden_at') IS NULL OR cc.user_id = $2)
         ${await andNotBlocked(db, 'cc.user_id', '$2')}
       ORDER BY cc.created_at ASC, cc.id ASC
       LIMIT $3`,
      [target.post.id, req.user.userId, COMMENTS_MAX_SHOWN]
    );
    res.json({
      comments: result.rows.map((row) => visibleComment(row, req.user.userId)),
      max: COMMENTS_MAX_SHOWN
    });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: COMMENT_UNAVAILABLE_MESSAGE, code: 'unavailable' });
    res.status(500).json({ error: COMMENT_SERVER_ERROR_MESSAGE });
  }
});

router.post('/:slug/posts/:postId/comments', auth, async (req, res) => {
  const userId = req.user.userId;
  const content = req.body?.content;

  // Filtro antes de qualquer validação ou gravação: sem texto no banco,
  // sem texto em log, sem ida para a IA. A tela abre a ajuda com crisis.
  // Mesma lista de transtorno alimentar e mesmo AVISO CALMO dos posts.
  // Texto enorme: o 400 de «longo demais» antes de qualquer filtro.
  if (tooLongToFilter(content)) return res.status(400).json({ error: COMMENT_TOO_LONG_MESSAGE });
  const crisisCheck = typeof content === 'string' ? checkCommunityText(content) : null;
  // Só crise de verdade pausa os avisos; o aviso calmo de alimentação não (Isaac, 22/12).
  if (crisisCheck && crisisCheck.level !== 'aviso') await pausarAvisosPorCrise(db, req.user.userId);
  if (crisisCheck && crisisCheck.level === 'aviso') {
    return res.status(200).json({ commented: false, ...noticeResponseFields() });
  }
  if (crisisCheck) {
    return res.status(200).json({
      commented: false,
      ...crisisResponseFields(crisisCheck),
      message: COMMENT_CRISIS_MESSAGE
    });
  }
  if (await denySuspended(req, res)) return;

  if (content != null && typeof content !== 'string') {
    return res.status(400).json({ error: COMMENT_NOT_TEXT_MESSAGE });
  }
  const text = (content || '').trim();
  if (!text) return res.status(400).json({ error: COMMENT_EMPTY_MESSAGE });
  if (noteLength(text) > COMMENT_MAX_CHARS) {
    return res.status(400).json({ error: COMMENT_TOO_LONG_MESSAGE });
  }

  let client;
  try {
    const target = await commentPostTarget(req, res);
    if (!target) return;
    if (target.community.hidden_at) return res.status(403).json(pausedBody());
    if (isReadOnlyCommunity(target.community.slug)) {
      return res.status(403).json({ error: COMMENT_READ_ONLY_MESSAGE, code: 'read_only' });
    }
    // 7 dias na área primeiro (como no post), depois ser membro.
    const post = await checkPostAccess(userId, target.community, deviceTimezoneFromRequest(req));
    if (post.unavailable) {
      return res.status(503).json({ error: POST_AREAS_UNAVAILABLE_MESSAGE, code: 'unavailable' });
    }
    if (!post.ok) {
      return res.status(403).json({ ...post.body, community_area: target.community.area || null });
    }
    const memberRes = await db.query(
      'SELECT * FROM community_members WHERE community_id = $1 AND user_id = $2',
      [target.community.id, userId]
    );
    if (!memberRes.rows[0]) {
      return res.status(403).json({ error: COMMENT_NOT_MEMBER_MESSAGE, code: 'not_member' });
    }

    // Contar e gravar na mesma transação, com a linha da pessoa travada:
    // dois pedidos ao mesmo tempo não passam da cota.
    client = await db.connect();
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (await denySuspended(req, res, client)) return;
    const countRes = await client.query(
      `SELECT COUNT(*) AS total FROM community_comments
       WHERE user_id = $1 AND created_at > NOW() - INTERVAL '24 hours'`,
      [userId]
    );
    if (parseInt(countRes.rows[0].total) >= COMMENTS_PER_DAY) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error: COMMENT_RATE_LIMIT_MESSAGE, limit: COMMENTS_PER_DAY });
    }

    const result = await client.query(
      `INSERT INTO community_comments (post_id, user_id, content)
       VALUES ($1, $2, $3) RETURNING *`,
      [target.post.id, userId, text]
    );
    await client.query('COMMIT');

    const { user_id: _autor, ...criado } = result.rows[0];
    res.status(201).json({
      comment: {
        ...criado,
        is_mine: true,
        supports: 0,
        supported_by_me: false,
        hidden: false
      }
    });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    }
    // Sem log: nada do pedido (nem o texto do comentário) vai para o console.
    if (isMissingSchema(err)) return res.status(503).json({ error: COMMENT_UNAVAILABLE_MESSAGE, code: 'unavailable' });
    res.status(500).json({ error: COMMENT_SERVER_ERROR_MESSAGE });
  } finally {
    if (client) client.release();
  }
});

// Denúncia de comentário. A crise no texto livre não impede a denúncia (o
// comentário pode ser perigoso), mas o texto não é gravado nem logado.
router.post('/:slug/posts/:postId/comments/:commentId/report', auth, async (req, res) => {
  const userId = req.user.userId;
  const { reason, details } = req.body || {};

  // Texto enorme: o 400 de «longo demais» antes de qualquer filtro.
  if (tooLongToFilter(details)) return res.status(400).json({ error: COMMENT_DETAILS_TOO_LONG_MESSAGE });
  const crisisLevel = typeof details === 'string' ? classifyNote(details) : null;
  const refuse = (status, payload) => {
    if (crisisLevel) {
      return res.status(200).json({
        reported: false,
        crisis: true,
        crisis_level: crisisLevel,
        message: COMMENT_REPORT_CRISIS_NOT_SENT_MESSAGE
      });
    }
    return res.status(status).json(payload);
  };

  const postId = parsePostId(req.params.postId);
  const commentId = parsePostId(req.params.commentId);
  if (!postId) return refuse(404, { error: COMMENT_POST_NOT_FOUND_MESSAGE });
  if (!commentId) return refuse(404, { error: COMMENT_NOT_FOUND_MESSAGE });
  if (!isValidReason(reason)) return refuse(400, { error: REPORT_REASON_MESSAGE });

  let cleanDetails = null;
  if (!crisisLevel && details != null) {
    if (typeof details !== 'string') return refuse(400, { error: COMMENT_DETAILS_NOT_TEXT_MESSAGE });
    const text = details.trim();
    if (noteLength(text) > NOTE_MAX_CHARS) {
      return refuse(400, { error: COMMENT_DETAILS_TOO_LONG_MESSAGE });
    }
    cleanDetails = text || null;
  }

  let client;
  try {
    // Segunda conferência 18+ antes de gravar, como na denúncia de post.
    if (!(await hasAdultConfirmation(userId))) return refuse(403, adultRequiredBody());

    const commRes = await db.query('SELECT * FROM communities WHERE slug = $1', [req.params.slug]);
    const community = commRes.rows[0];
    if (!community) return refuse(404, { error: 'Comunidade não encontrada.' });

    // Denunciar (decisão de 01/12, «Sim nas 3»): ABERTO a toda conta 18+,
    // sem ser membro e sem os 7 dias, para ninguém ficar sem como avisar de
    // um post ruim. A de quem ainda não participa não esconde sozinha: vai
    // para a fila do admin (countingReportRows). Com a constante em true,
    // pediria os 7 dias da área (lib/community-participation.js).
    if (participationRules.REPORT_NEEDS_PARTICIPATION) {
      const refusal = await participationRefusal(userId, community, deviceTimezoneFromRequest(req));
      if (refusal) return refuse(refusal.status, refusal.body);
    }

    client = await db.connect();
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);

    // Só o comentário (OF cc): apagar o post trava post e depois comentários;
    // travar o post aqui também seria a ordem contrária.
    const commentRes = await client.query(
      `SELECT cc.id, cc.user_id, cc.created_at, cc.hidden_at, cc.restored_at
       FROM community_comments cc
       JOIN community_posts cp ON cp.id = cc.post_id
       WHERE cc.id = $1 AND cp.id = $2 AND cp.community_id = $3
       FOR UPDATE OF cc`,
      [commentId, postId, community.id]
    );
    const comment = commentRes.rows[0];
    if (!comment) {
      await client.query('ROLLBACK');
      return refuse(404, { error: COMMENT_NOT_FOUND_MESSAGE });
    }
    if (Number(comment.user_id) === Number(userId)) {
      await client.query('ROLLBACK');
      return refuse(400, { error: COMMENT_OWN_REPORT_MESSAGE });
    }

    // Quem ainda não participa (sem os 7 dias): a denúncia vale, mas não
    // esconde sozinha nem usa a cota do «perigoso».
    const participates = await reporterParticipates(userId, community, client);
    let fastTrack = false;
    if (reason === URGENT_REASON && participates) {
      const quotaRes = await client.query(
        `SELECT COUNT(*) AS total FROM community_comment_reports
         WHERE reporter_id = $1 AND fast_track = true
           AND created_at > NOW() - INTERVAL '24 hours'`,
        [userId]
      );
      fastTrack = parseInt(quotaRes.rows[0].total) < FAST_TRACK_PER_DAY;
    }

    const insertRes = await client.query(
      `INSERT INTO community_comment_reports (comment_id, reporter_id, reason, details, fast_track, created_at)
       VALUES ($1, $2, $3, $4, $5, clock_timestamp())
       ON CONFLICT (comment_id, reporter_id) DO NOTHING
       RETURNING id`,
      [commentId, userId, reason, cleanDetails, fastTrack]
    );
    if (insertRes.rowCount !== 1) {
      await client.query('ROLLBACK');
      return refuse(409, { error: COMMENT_DUPLICATE_REPORT_MESSAGE, already_reported: true });
    }

    if (!comment.hidden_at) {
      const since = comment.restored_at || null;
      const countRes = await client.query(
        `SELECT reporter_id, reason, fast_track, COUNT(*) AS total
         FROM community_comment_reports
         WHERE comment_id = $1
           AND ($2::timestamptz IS NULL OR created_at > $2::timestamptz)
         GROUP BY reporter_id, reason, fast_track`,
        [commentId, since]
      );
      const counted = await countingReportRows(countRes.rows, community, client, [[Number(userId), participates]]);
      if (shouldHide(counted)) {
        const hiddenReason = pickHiddenReason(counted);
        await client.query(
          `UPDATE community_comments
           SET hidden_at = NOW(), hidden_reason = $2
           WHERE id = $1 AND hidden_at IS NULL`,
          [commentId, hiddenReason]
        );
        await recordAutomaticHide(client, {
          userId: comment.user_id, kind: 'comment', itemId: commentId, itemDate: comment.created_at, reason: hiddenReason
        });
        await client.query(
          `UPDATE community_comment_reports
           SET hid_comment_at = NOW()
           WHERE comment_id = $1
             AND ($2::timestamptz IS NULL OR created_at > $2::timestamptz)
             AND reporter_id = ANY($3::int[])`,
          [commentId, since, counted.map((r) => Number(r.reporter_id))]
        );
      }
    }

    await client.query('COMMIT');
    noticeReportAfterResponse(reason);
    noticeDecisionsAfterResponse();

    if (crisisLevel) {
      return res.status(201).json({
        reported: true,
        crisis: true,
        crisis_level: crisisLevel,
        message: COMMENT_REPORT_CRISIS_SAVED_MESSAGE
      });
    }
    res.status(201).json({ reported: true, message: COMMENT_REPORT_DONE_MESSAGE });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    }
    // Sem log: nada do pedido (nem o texto da denúncia) vai para o console.
    if (isMissingSchema(err)) return refuse(503, { error: COMMENT_UNAVAILABLE_MESSAGE, code: 'unavailable' });
    refuse(500, { error: COMMENT_SERVER_ERROR_MESSAGE });
  } finally {
    if (client) client.release();
  }
});

// Comentário que pode receber apoio: existe, é do post e da comunidade e
// não está escondido. Não aponta quem apoiou.
async function commentSupportTarget(req, res) {
  const postId = parsePostId(req.params.postId);
  const commentId = parsePostId(req.params.commentId);
  if (!postId || !commentId) {
    res.status(404).json({ error: COMMENT_NOT_FOUND_MESSAGE });
    return null;
  }
  const commRes = await db.query('SELECT id, slug, area FROM communities WHERE slug = $1', [req.params.slug]);
  const community = commRes.rows[0];
  if (!community) {
    res.status(404).json({ error: 'Comunidade não encontrada.' });
    return null;
  }
  if (isReadOnlyCommunity(community.slug)) {
    res.status(403).json({ error: READ_ONLY_MESSAGE, code: 'read_only' });
    return null;
  }
  const result = await db.query(
    `SELECT cc.id, cc.user_id, cp.user_id AS post_author_id,
            (to_jsonb(cc) ->> 'hidden_at') IS NOT NULL AS hidden
     FROM community_comments cc
     JOIN community_posts cp ON cp.id = cc.post_id
     WHERE cc.id = $1 AND cp.id = $2 AND cp.community_id = $3`,
    [commentId, postId, community.id]
  );
  const found = result.rows[0];
  const { post_author_id: postAuthorId, ...comment } = found || {};
  // Bloqueio com quem comentou ou com o dono do post: o comentário não existe
  // para quem pede.
  if (!found || comment.hidden
    || await blockedEitherWay(db, req.user.userId, comment.user_id)
    || await blockedEitherWay(db, req.user.userId, postAuthorId)) {
    res.status(404).json({ error: COMMENT_NOT_FOUND_MESSAGE });
    return null;
  }
  return { ...comment, community };
}

async function commentSupportTotal(commentId) {
  const result = await db.query(
    'SELECT COUNT(*)::int AS total FROM community_comment_supports WHERE comment_id = $1',
    [commentId]
  );
  return Number(result.rows[0]?.total) || 0;
}

router.post('/:slug/posts/:postId/comments/:commentId/support', auth, async (req, res) => {
  if (await denySuspended(req, res)) return;
  const userId = req.user.userId;
  try {
    const comment = await commentSupportTarget(req, res);
    if (!comment) return;
    if (Number(comment.user_id) === Number(userId)) {
      return res.status(403).json({ error: COMMENT_SUPPORT_OWN_MESSAGE, code: 'own_comment' });
    }
    // Apoiar é participar: 7 dias na área (decisão de 30/11).
    const refusal = await participationRefusal(userId, comment.community, deviceTimezoneFromRequest(req));
    if (refusal) return res.status(refusal.status).json(refusal.body);
    const insertRes = await db.query(
      `INSERT INTO community_comment_supports (comment_id, user_id)
       VALUES ($1, $2)
       ON CONFLICT (comment_id, user_id) DO NOTHING
       RETURNING id`,
      [comment.id, userId]
    );
    if (insertRes.rowCount !== 1) {
      return res.status(409).json({ error: COMMENT_SUPPORT_DUPLICATE_MESSAGE, code: 'already_supported' });
    }
    res.status(201).json({ supported: true, supports: await commentSupportTotal(comment.id) });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: COMMENT_UNAVAILABLE_MESSAGE, code: 'unavailable' });
    res.status(500).json({ error: COMMENT_SERVER_ERROR_MESSAGE });
  }
});

router.delete('/:slug/posts/:postId/comments/:commentId/support', auth, async (req, res) => {
  const userId = req.user.userId;
  try {
    const comment = await commentSupportTarget(req, res);
    if (!comment) return;
    const result = await db.query(
      'DELETE FROM community_comment_supports WHERE comment_id = $1 AND user_id = $2',
      [comment.id, userId]
    );
    res.json({
      supported: false,
      removed: Boolean(result.rowCount),
      supports: await commentSupportTotal(comment.id)
    });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: COMMENT_UNAVAILABLE_MESSAGE, code: 'unavailable' });
    res.status(500).json({ error: COMMENT_SERVER_ERROR_MESSAGE });
  }
});

// ============================================
// BLOQUEAR PESSOA (PR 0, 22/12; user_blocks, migração 011)
// POST /api/communities/:slug/posts/:postId/block
// POST /api/communities/:slug/posts/:postId/comments/:commentId/block
//
// O site manda o id do post ou do comentário, nunca o user_id: o servidor
// acha o autor. Resposta neutra (não diz se já havia bloqueio). Vale nos
// dois sentidos: nenhum dos dois vê, apoia ou comenta o conteúdo do outro.
// Não encerra Duo/Rival: se os dois estão num par ativo, recusa (409) e
// manda ao «Bloquear» do chat, que encerra o par às claras. Desbloquear:
// GET/DELETE /api/users/me/blocks (Ajustes). Antes da 011: 503 calmo.
// ============================================
router.post('/:slug/posts/:postId/block', auth, async (req, res) => {
  const postId = parsePostId(req.params.postId);
  if (!postId) return res.status(404).json({ error: BLOCK_NOT_FOUND_MESSAGE, code: 'not_found' });
  try {
    // Post escondido só o autor vê: para os outros, não existe.
    const result = await db.query(
      `SELECT cp.user_id
       FROM community_posts cp
       JOIN communities c ON c.id = cp.community_id
       WHERE cp.id = $1 AND c.slug = $2
         AND ((to_jsonb(cp) ->> 'hidden_at') IS NULL OR cp.user_id = $3)`,
      [postId, req.params.slug, req.user.userId]
    );
    return await blockAuthor(req, res, result.rows[0] ? result.rows[0].user_id : null);
  } catch (err) {
    return blockFailed(res, err);
  }
});

router.post('/:slug/posts/:postId/comments/:commentId/block', auth, async (req, res) => {
  const postId = parsePostId(req.params.postId);
  const commentId = parsePostId(req.params.commentId);
  if (!postId || !commentId) return res.status(404).json({ error: BLOCK_NOT_FOUND_MESSAGE, code: 'not_found' });
  try {
    const result = await db.query(
      `SELECT cc.user_id
       FROM community_comments cc
       JOIN community_posts cp ON cp.id = cc.post_id
       JOIN communities c ON c.id = cp.community_id
       WHERE cc.id = $1 AND cp.id = $2 AND c.slug = $3
         AND ((to_jsonb(cc) ->> 'hidden_at') IS NULL OR cc.user_id = $4)`,
      [commentId, postId, req.params.slug, req.user.userId]
    );
    return await blockAuthor(req, res, result.rows[0] ? result.rows[0].user_id : null);
  } catch (err) {
    return blockFailed(res, err);
  }
});

// ============================================
// CRIAR COMUNIDADE
// POST /api/communities
// Body: { name, area, category (o assunto, opcional), description (as regras,
//         opcional), icon, cover_color }
//
// Ordem: filtro de crise no nome, no assunto e nas regras (o portão 18+ já
// mostra a ajuda antes, até para quem não tem 18+) → textos válidos → área →
// 1 missão de 30 dias CONCLUÍDA (dono ou parceiro do Duo; antes eram 3
// missões de qualquer tamanho) → limite de 1 por semana, com a linha da
// pessoa travada → grava. Antes da 013 (sem communities.area): 503 calmo.
// ============================================
router.post('/', auth, async (req, res) => {
  const { area, icon, cover_color } = req.body || {};
  const userId = req.user.userId;

  const name = optionalText(req.body?.name);
  const topic = optionalText(req.body?.category);
  const description = optionalText(req.body?.description);

  // Texto enorme: o 400 de cada campo antes de qualquer filtro.
  for (const [field, error, code] of [
    [req.body?.name, CREATE_NAME_MESSAGE, 'invalid_name'],
    [req.body?.category, CREATE_TOPIC_MESSAGE, 'invalid_topic'],
    [req.body?.description, CREATE_DESCRIPTION_MESSAGE, 'invalid_description'],
    [icon, CREATE_ICON_MESSAGE, 'invalid_icon']
  ]) {
    if (tooLongToFilter(field)) return res.status(400).json({ error, code });
  }

  // Crise primeiro: nada é gravado e o texto não vai para log nem para o banco.
  for (const field of [req.body?.name, req.body?.category, req.body?.description, icon]) {
    const level = typeof field === 'string' ? classifyNote(field) : null;
    if (level) {
      // Crise pausa os avisos por 24 h. A porta 18+ já pausa por nome e
      // descrição; aqui cobre também tema e ícone.
      await pausarAvisosPorCrise(db, req.user.userId);
      return res.status(200).json({
        saved: false,
        crisis: true,
        crisis_level: level,
        message: CREATE_CRISIS_MESSAGE
      });
    }
  }
  if (await denySuspended(req, res)) return;

  if (!name.ok || !topic.ok || !description.ok) {
    return res.status(400).json({ error: CREATE_TEXT_MESSAGE, code: 'invalid_text' });
  }
  if (!name.value || Array.from(name.value).length > CREATE_NAME_MAX) {
    return res.status(400).json({ error: CREATE_NAME_MESSAGE, code: 'invalid_name' });
  }
  const slug = slugOf(name.value);
  if (slug.length < 2) {
    return res.status(400).json({ error: CREATE_NAME_LETTERS_MESSAGE, code: 'invalid_name' });
  }
  if (!isValidArea(area)) {
    return res.status(400).json({ error: AREA_INVALID_MESSAGE, code: 'invalid_area' });
  }
  if (topic.value && Array.from(topic.value).length > CREATE_TOPIC_MAX) {
    return res.status(400).json({ error: CREATE_TOPIC_MESSAGE, code: 'invalid_topic' });
  }
  if (description.value && Array.from(description.value).length > CREATE_DESCRIPTION_MAX) {
    return res.status(400).json({ error: CREATE_DESCRIPTION_MESSAGE, code: 'invalid_description' });
  }
  // Ícone: opcional; se vier, só emoji (nada de palavra livre).
  if (icon !== undefined && icon !== null && icon !== '' && !isEmojiIcon(icon)) {
    return res.status(400).json({ error: CREATE_ICON_MESSAGE, code: 'invalid_icon' });
  }
  if (CREATE_RESERVED_SLUGS.includes(slug)) {
    return res.status(409).json({ error: CREATE_DUPLICATE_MESSAGE, code: 'name_taken' });
  }

  let client;
  try {
    // Só missão pessoal (tabela missions) de 30 dias ou mais, concluída.
    const doneRes = await db.query(
      `SELECT COUNT(*) AS total FROM missions
       WHERE (user_id = $1 OR partner_id = $1)
         AND status = 'completed'
         AND duration_days >= $2`,
      [userId, CREATE_MIN_DAYS]
    );
    const done = parseInt(doneRes.rows[0].total, 10) || 0;
    if (done < 1) {
      return res.status(403).json({
        error: CREATE_LOCKED_MESSAGE,
        code: 'needs_completed_mission',
        locked: true,
        missions_done: 0,
        needed: 1
      });
    }

    // Limite e gravação na mesma transação, com a linha da pessoa travada:
    // dois pedidos ao mesmo tempo não criam duas.
    client = await db.connect();
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (await denySuspended(req, res, client)) return;
    const recentRes = await client.query(
      `SELECT COUNT(*) AS total FROM communities
       WHERE created_by = $1
         AND created_at > NOW() - INTERVAL '7 days'`,
      [userId]
    );
    if (parseInt(recentRes.rows[0].total, 10) >= CREATE_PER_WEEK) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error: CREATE_RATE_LIMIT_MESSAGE, code: 'create_limit', limit: CREATE_PER_WEEK });
    }

    const result = await client.query(
      `INSERT INTO communities (name, slug, description, category, area, icon, cover_color, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [name.value, slug, description.value, topic.value || area, area,
        isEmojiIcon(icon) ? icon : '⚡',
        typeof cover_color === 'string' && /^#[0-9a-fA-F]{6}$/.test(cover_color) ? cover_color : '#FF5C00',
        userId]
    );
    await client.query('COMMIT');

    res.status(201).json({
      community: result.rows[0],
      message: 'Comunidade criada.'
    });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    }
    if (err && err.code === '23505') {
      return res.status(409).json({ error: CREATE_DUPLICATE_MESSAGE, code: 'name_taken' });
    }
    if (isMissingSchema(err)) {
      return res.status(503).json({ error: CREATE_UNAVAILABLE_MESSAGE, code: 'unavailable' });
    }
    // Sem log: nada do pedido vai para o console.
    res.status(500).json({ error: CREATE_SERVER_ERROR_MESSAGE });
  } finally {
    if (client) client.release();
  }
});

module.exports = router;
