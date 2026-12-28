// ============================================
// NEXUS — Maratona da comunidade (PR E; refeita)
//
// Decisão de 26/11 (mérito e Maratona) e plano do Vitrúvio (PR E):
// - Um membro cria a Maratona na comunidade (mesma regra de "voz" do post:
//   membro + 7 dias cumpridos numa missão da área, decisão de 30/11, +
//   comunidade que não é só leitura). Entrar pede o mesmo.
// - O grupo entra e registra o dia. O progresso é do GRUPO: sem ranking
//   individual no beta.
// - O dia é o de Lisboa (relógio do banco, Europe/Lisbon), não UTC.
// - Check-ins na tabela própria (migração 017), nunca em checkins (essa é a
//   das missões pessoais; o código antigo gravava lá: bug corrigido).
// - A Maratona não conta para o título (lib/merit só lê missions).
// - Moeda (migração 030, sim do Isaac em 23/12): registrar o dia dá a moeda
//   do dia com a MESMA chave do check-in (dia:AAAA-MM-DD, aqui a data de
//   Lisboa do registro). No máximo 1 moeda por data no total, somando
//   check-in e Maratona, na mesma transação e com a mesma tolerância à
//   tabela ausente (lib/coins.js, awardDayCoin).
// - Filtro de crise no título e no mínimo do dia; 18+ em tudo.
//
// Os modos antigos (solo e duo dentro da comunidade) saíram: só a Maratona.
// As rotas antigas de ranking individual e de "scope" respondem 410.
// Antes da 017: 503 calmo.
// ============================================

const express  = require('express');
const { db } = require('../lib/db');
const auth     = require('../middleware/auth');
const { makeAdultGate } = require('../lib/adult-gate');
const { classifyNote } = require('../lib/crisis-filter');
const { pausarAvisosPorCrise } = require('../lib/reminder-pause');
const { tooLongToFilter } = require('../lib/note-limit');
const { isReadOnlyCommunity, READ_ONLY_MESSAGE } = require('../lib/community-access');
const { participationOf, participationLockedBody } = require('../lib/community-participation');
const { deviceTimezoneFromRequest } = require('../lib/reminder-schedule');
const { awardDayCoin } = require('../lib/coins');
const { andCreatorNotBlocked } = require('../lib/community-blocks');
const { denySuspended } = require('../lib/suspension');
const { HIDDEN_MARATHON_MESSAGE, hiddenSql, isOfficial, pausedBody, hiddenCommunityGate } = require('../lib/hidden-content');
const router   = express.Router();

// Portão 18+ (lib/adult-gate.js): todas as rotas deste arquivo exigem login
// e 18+ confirmado. Sem a confirmação: 403 com code adult_confirmation_required.
const { gate: adultGate } = makeAdultGate(db);
router.use(adultGate);
router.param('slug', hiddenCommunityGate);

const TIME_ZONE = 'Europe/Lisbon';
const MIN_DAYS = 3;
const MAX_DAYS = 30;
const MIN_PEOPLE = 2;
const MAX_PEOPLE = 100;
const MAX_START_AHEAD_DAYS = 14;
const TITLE_MAX = 60;
const MINIMUM_MAX = 140;

// Textos novos (para o sim do dono do projeto).
const T = {
  crisis: 'A maratona não foi criada. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.',
  title: `Dê um nome à maratona, com até ${TITLE_MAX} caracteres.`,
  minimum: `Escreva o mínimo de cada dia, com até ${MINIMUM_MAX} caracteres.`,
  text: 'O nome e o mínimo do dia precisam ser texto. Escreva de novo e envie.',
  days: `A maratona dura de ${MIN_DAYS} a ${MAX_DAYS} dias.`,
  people: `A maratona aceita de ${MIN_PEOPLE} a ${MAX_PEOPLE} pessoas.`,
  start: `Escolha um dia de início entre hoje e daqui a ${MAX_START_AHEAD_DAYS} dias.`,
  notMemberCreate: 'Entre na comunidade para criar uma maratona.',
  notMemberJoin: 'Entre na comunidade para participar da maratona.',
  notFound: 'Maratona não encontrada.',
  communityNotFound: 'Comunidade não encontrada.',
  ended: 'Esta maratona já terminou.',
  full: 'Esta maratona já está cheia.',
  notParticipant: 'Entre na maratona para registrar o dia.',
  notMemberCheckin: 'Entre na comunidade para registrar o dia na maratona.',
  notStarted: 'A maratona ainda não começou. O registro abre no primeiro dia.',
  alreadyDone: 'Você já registrou o dia de hoje na maratona.',
  done: 'Dia registrado na maratona.',
  created: 'Maratona criada.',
  openMarathon: 'Você já tem uma maratona aberta nesta comunidade. Quando ela terminar, você pode criar outra.',
  joined: 'Você entrou na maratona.',
  unavailable: 'A maratona ainda não está disponível. Tente de novo mais tarde.',
  server: 'Não deu para concluir agora. Tente de novo daqui a pouco.',
  gone: 'Esta rota foi desativada. Use a Maratona da comunidade.'
};

function isMissingSchema(err) {
  return err && (err.code === '42703' || err.code === '42P01');
}

function fail(res, err) {
  if (isMissingSchema(err)) return res.status(503).json({ error: T.unavailable, code: 'unavailable' });
  // Sem log: nada do pedido vai para o console.
  return res.status(500).json({ error: T.server });
}

function parseId(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/.test(value)) return null;
  const id = Number(value);
  return id <= 2147483647 ? id : null;
}

// Só número de verdade (não texto), inteiro e dentro dos limites.
function intIn(value, min, max) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function cleanText(value) {
  if (value === undefined || value === null) return { ok: true, value: '' };
  if (typeof value !== 'string') return { ok: false };
  return { ok: true, value: value.replace(/\s+/g, ' ').trim() };
}

// "Hoje" e o dia da maratona sempre pelo relógio do banco, em Lisboa.
const TODAY_SQL = `(NOW() AT TIME ZONE '${TIME_ZONE}')::date`;

// Dia registrado na Maratona: a moeda do dia, dentro da mesma transação.
// A chave é só a data (dia:AAAA-MM-DD), a mesma do check-in: se a pessoa
// já ganhou a moeda desta data (check-in ou outra Maratona), não ganha de
// novo. Devolve 1 ou 0; sem a 030 (42P01) ou sem permissão (42501), 0 e o
// registro segue. Outro erro sobe e desfaz o registro.
async function onMarathonDayDone(client, event) {
  return awardDayCoin(client, event.userId, event.dayDate);
}

async function findCommunity(slug, userId) {
  const result = await db.query(
    `SELECT c.id, c.slug, c.name, to_jsonb(c) ->> 'area' AS area, ${hiddenSql('c')} AS hidden,
            EXISTS (
              SELECT 1 FROM community_members m
              WHERE m.community_id = c.id AND m.user_id = $2
            ) AS is_member
     FROM communities c
     WHERE c.slug = $1`,
    [slug, userId]
  );
  return result.rows[0] || null;
}

// Quem pode criar ou entrar numa Maratona: a mesma regra do post (decisão
// de 30/11): 7 dias cumpridos numa missão pessoal da área da comunidade
// (lib/community-participation). Registrar o dia numa Maratona em que a
// pessoa já está não passa por aqui: ela já tinha os 7 dias ao entrar.
async function participationAccess(userId, community, deviceTimezone = null) {
  const participation = await participationOf(userId, community.area, db, new Date(), deviceTimezone);
  if (isReadOnlyCommunity(community.slug)) {
    return { ok: false, participation, body: { error: READ_ONLY_MESSAGE, code: 'read_only', locked: true } };
  }
  if (participation.allowed) return { ok: true, participation };
  return { ok: false, participation, body: participationLockedBody(participation) };
}

async function findMarathon(missionId, communityId, userId, executor = db, lock = false) {
  const result = await executor.query(
    `SELECT cm.id, cm.title, cm.description, cm.duration_days, cm.max_participants,
            cm.start_day, (cm.start_day + cm.duration_days - 1) AS end_day,
            ${TODAY_SQL} AS today,
            (${TODAY_SQL} - cm.start_day + 1)::int AS day_number,
            cm.created_by, ${hiddenSql('cm')} AS hidden,
            EXISTS (
              SELECT 1 FROM community_mission_participants p
              WHERE p.community_mission_id = cm.id AND p.user_id = $3
            ) AS is_participant
     FROM community_missions cm
     WHERE cm.id = $1 AND cm.community_id = $2
       AND cm.mode = 'maratona' AND cm.start_day IS NOT NULL
     ${lock ? 'FOR UPDATE OF cm' : ''}`,
    [missionId, communityId, userId]
  );
  const m = result.rows[0];
  // Escondida (migração 035): só existe para quem já entrou e para quem criou.
  // Com a linha travada, quem esperou o «esconder» já lê escondida.
  if (!m || (m.hidden && !m.is_participant && Number(m.created_by) !== Number(userId))) return null;
  return m;
}

// Quem criou não sai na resposta: só se dá para denunciar e se está escondida.
function reportFields(m, userId) {
  return {
    can_report: Number(m.created_by) !== Number(userId) && !isOfficial(m),
    ...(m.hidden ? { hidden: true, hidden_message: HIDDEN_MARATHON_MESSAGE } : {})
  };
}

function phase(m) {
  const day = Number(m.day_number);
  if (day < 1) return 'upcoming';
  if (day > Number(m.duration_days)) return 'ended';
  return 'active';
}

// ============================================
// LISTAR AS MARATONAS DA COMUNIDADE (as que não terminaram)
// GET /api/community-missions/:slug
// ============================================
router.get('/:slug', auth, async (req, res) => {
  const userId = req.user.userId;
  try {
    const community = await findCommunity(req.params.slug, userId);
    if (!community) return res.status(404).json({ error: T.communityNotFound });
    const result = await db.query(
      `SELECT cm.id, cm.title, cm.description, cm.duration_days, cm.max_participants,
              to_char(cm.start_day, 'YYYY-MM-DD') AS start_day,
              (${TODAY_SQL} - cm.start_day + 1)::int AS day_number,
              cm.created_by, ${hiddenSql('cm')} AS hidden,
              (SELECT COUNT(*)::int FROM community_mission_participants p
               WHERE p.community_mission_id = cm.id) AS participants,
              EXISTS (
                SELECT 1 FROM community_mission_participants p2
                WHERE p2.community_mission_id = cm.id AND p2.user_id = $2
              ) AS is_participant
       FROM community_missions cm
       WHERE cm.community_id = $1
         AND cm.mode = 'maratona' AND cm.start_day IS NOT NULL
         AND cm.start_day + cm.duration_days - 1 >= ${TODAY_SQL}
         AND (NOT ${hiddenSql('cm')} OR cm.created_by = $2 OR EXISTS (
           SELECT 1 FROM community_mission_participants p3
           WHERE p3.community_mission_id = cm.id AND p3.user_id = $2
         ))
         ${await andCreatorNotBlocked(db, 'cm.created_by', '$2')}
       ORDER BY cm.start_day ASC, cm.id ASC`,
      [community.id, userId]
    );
    // Olhar é livre; criar e entrar pedem ser membro + 7 dias na área.
    const access = await participationAccess(userId, community, deviceTimezoneFromRequest(req));
    const canParticipate = community.is_member && access.ok;
    const canCreate = canParticipate && !community.hidden;
    res.json({
      marathons: result.rows.map(({ created_by, hidden, ...m }) => ({
        ...m, phase: phase(m), ...reportFields({ created_by, hidden }, userId)
      })),
      can_create: canCreate,
      can_join: canParticipate,
      participation: access.participation || null
    });
  } catch (err) {
    fail(res, err);
  }
});

// ============================================
// CRIAR UMA MARATONA
// POST /api/community-missions/:slug
// Body: { title, description (o mínimo de cada dia), duration_days,
//         max_participants, start_day ('AAAA-MM-DD', em Lisboa) }
// ============================================
router.post('/:slug', auth, async (req, res) => {
  const userId = req.user.userId;
  const body = req.body || {};

  // Texto enorme: o 400 de cada campo antes de qualquer filtro.
  if (tooLongToFilter(body.title)) return res.status(400).json({ error: T.title, code: 'invalid_title' });
  if (tooLongToFilter(body.description)) return res.status(400).json({ error: T.minimum, code: 'invalid_minimum' });

  // Crise primeiro: nada é gravado; o texto não vai para o banco nem para o log.
  for (const field of [body.title, body.description]) {
    const level = typeof field === 'string' ? classifyNote(field) : null;
    if (level) {
      // Crise pausa os avisos por 24 h (sem guardar o motivo; falha não quebra).
      await pausarAvisosPorCrise(db, userId);
      return res.status(200).json({ saved: false, crisis: true, crisis_level: level, message: T.crisis });
    }
  }
  if (await denySuspended(req, res)) return;
  const title = cleanText(body.title);
  const minimum = cleanText(body.description);
  if (!title.ok || !minimum.ok) return res.status(400).json({ error: T.text, code: 'invalid_text' });
  if (!title.value || Array.from(title.value).length > TITLE_MAX) {
    return res.status(400).json({ error: T.title, code: 'invalid_title' });
  }
  if (!minimum.value || Array.from(minimum.value).length > MINIMUM_MAX) {
    return res.status(400).json({ error: T.minimum, code: 'invalid_minimum' });
  }
  const days = intIn(body.duration_days, MIN_DAYS, MAX_DAYS);
  if (!days) return res.status(400).json({ error: T.days, code: 'invalid_days' });
  const people = body.max_participants == null ? MAX_PEOPLE : intIn(body.max_participants, MIN_PEOPLE, MAX_PEOPLE);
  if (!people) return res.status(400).json({ error: T.people, code: 'invalid_people' });
  if (body.start_day != null && (typeof body.start_day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.start_day))) {
    return res.status(400).json({ error: T.start, code: 'invalid_start' });
  }

  let client;
  try {
    const community = await findCommunity(req.params.slug, userId);
    if (!community) return res.status(404).json({ error: T.communityNotFound });
    // Escondida: nada novo. Entrar numa que já existe e registrar o dia continuam.
    if (community.hidden) return res.status(403).json(pausedBody());
    if (!community.is_member) return res.status(403).json({ error: T.notMemberCreate, code: 'not_member' });
    const access = await participationAccess(userId, community, deviceTimezoneFromRequest(req));
    if (!access.ok) return res.status(403).json(access.body);

    // Decisão do dono do projeto (27/11): no máximo 1 maratona criada pela
    // pessoa e ainda não terminada (futura ou em andamento) em cada
    // comunidade. Contagem e gravação na mesma transação, com a linha da
    // pessoa travada: dois pedidos ao mesmo tempo não criam duas. Sem
    // migração (um índice único não sabe o que é "ainda não terminou").
    client = await db.connect();
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (await denySuspended(req, res, client)) return;
    const openRes = await client.query(
      `SELECT COUNT(*)::int AS total FROM community_missions
       WHERE community_id = $1 AND created_by = $2
         AND mode = 'maratona' AND start_day IS NOT NULL
         AND start_day + duration_days - 1 >= ${TODAY_SQL}`,
      [community.id, userId]
    );
    if (Number(openRes.rows[0].total) >= 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: T.openMarathon, code: 'open_marathon' });
    }

    // O início entra como data de Lisboa e é conferido pelo relógio do banco.
    const result = await client.query(
      `INSERT INTO community_missions
         (community_id, title, description, mode, scope, duration_days, max_participants,
          created_by, start_day, starts_at, ends_at, status)
       SELECT $1, $2, $3, 'maratona', 'comunidade', $4, $5, $6, d.day,
              (d.day::timestamp AT TIME ZONE '${TIME_ZONE}'),
              ((d.day + $4::int)::timestamp AT TIME ZONE '${TIME_ZONE}'),
              'open'
       FROM (SELECT COALESCE($7::date, ${TODAY_SQL}) AS day) d
       WHERE d.day BETWEEN ${TODAY_SQL} AND ${TODAY_SQL} + ${MAX_START_AHEAD_DAYS}
       RETURNING id, title, description, duration_days, max_participants,
                 to_char(start_day, 'YYYY-MM-DD') AS start_day`,
      [community.id, title.value, minimum.value, days, people, userId, body.start_day || null]
    );
    if (!result.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: T.start, code: 'invalid_start' });
    }

    // Quem cria entra.
    await client.query(
      `INSERT INTO community_mission_participants (community_mission_id, user_id)
       VALUES ($1, $2) ON CONFLICT (community_mission_id, user_id) DO NOTHING`,
      [result.rows[0].id, userId]
    );
    await client.query('COMMIT');
    res.status(201).json({ marathon: result.rows[0], message: T.created });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    }
    if (err && err.code === '22008') return res.status(400).json({ error: T.start, code: 'invalid_start' });
    fail(res, err);
  } finally {
    if (client) client.release();
  }
});

// ============================================
// RANKING INDIVIDUAL E "SCOPE" ANTIGOS: desativados (410)
// A Maratona do beta não tem ranking individual (decisão de 26/11).
// Ficam antes de /:slug/:missionId para não serem confundidos com ela.
// ============================================
router.get('/:slug/:missionId/ranking', auth, (req, res) => {
  res.status(410).json({ error: T.gone, code: 'gone' });
});

router.get('/:slug/scope/:scope', auth, (req, res) => {
  res.status(410).json({ error: T.gone, code: 'gone' });
});

// ============================================
// VER UMA MARATONA: o progresso do GRUPO
// GET /api/community-missions/:slug/:missionId
// Ler é aberto (18+), como a comunidade. Sem nomes e sem ranking.
// ============================================
router.get('/:slug/:missionId', auth, async (req, res) => {
  const userId = req.user.userId;
  const missionId = parseId(req.params.missionId);
  if (!missionId) return res.status(404).json({ error: T.notFound });
  try {
    const community = await findCommunity(req.params.slug, userId);
    if (!community) return res.status(404).json({ error: T.notFound });
    const m = await findMarathon(missionId, community.id, userId);
    if (!m) return res.status(404).json({ error: T.notFound });

    const counts = await db.query(
      `SELECT
         (SELECT COUNT(*)::int FROM community_mission_participants p WHERE p.community_mission_id = $1) AS participants,
         COALESCE((
           SELECT json_agg(json_build_object('day', d.day_number, 'done', d.done) ORDER BY d.day_number)
           FROM (
             SELECT k.day_number, COUNT(*)::int AS done
             FROM community_marathon_checkins k
             WHERE k.community_mission_id = $1
             GROUP BY k.day_number
           ) d
         ), '[]'::json) AS days,
         EXISTS (
           SELECT 1 FROM community_marathon_checkins k2
           WHERE k2.community_mission_id = $1 AND k2.user_id = $2 AND k2.day_date = ${TODAY_SQL}
         ) AS my_day_done`,
      [m.id, userId]
    );
    const row = counts.rows[0];
    const p = phase(m);
    const today = (row.days || []).find((d) => Number(d.day) === Number(m.day_number));
    res.json({
      marathon: {
        id: m.id,
        title: m.title,
        description: m.description,
        duration_days: Number(m.duration_days),
        max_participants: Number(m.max_participants),
        phase: p,
        day: p === 'active' ? Number(m.day_number) : null,
        starts_in_days: p === 'upcoming' ? 1 - Number(m.day_number) : null,
        ...reportFields(m, userId)
      },
      group: {
        participants: Number(row.participants) || 0,
        today_done: p === 'active' && today ? Number(today.done) : 0,
        days: row.days || []
      },
      me: { is_participant: m.is_participant === true, day_done: row.my_day_done === true }
    });
  } catch (err) {
    fail(res, err);
  }
});

// ============================================
// ENTRAR NUMA MARATONA (só membro da comunidade)
// POST /api/community-missions/:slug/:missionId/join
// ============================================
router.post('/:slug/:missionId/join', auth, async (req, res) => {
  if (await denySuspended(req, res)) return;
  const userId = req.user.userId;
  const missionId = parseId(req.params.missionId);
  if (!missionId) return res.status(404).json({ error: T.notFound });
  let client;
  try {
    const community = await findCommunity(req.params.slug, userId);
    if (!community) return res.status(404).json({ error: T.notFound });
    if (!community.is_member) return res.status(403).json({ error: T.notMemberJoin, code: 'not_member' });
    // Só leitura e 7 dias na área (decisão de 30/11): quem já era membro
    // sem os 7 dias lê a Maratona, mas não entra.
    const access = await participationAccess(userId, community, deviceTimezoneFromRequest(req));
    if (!access.ok) return res.status(403).json(access.body);

    // A maratona travada: dois pedidos ao mesmo tempo não passam do limite.
    client = await db.connect();
    await client.query('BEGIN');
    const m = await findMarathon(missionId, community.id, userId, client, true);
    if (!m) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: T.notFound });
    }
    if (phase(m) === 'ended') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: T.ended, code: 'ended' });
    }
    if (m.is_participant) {
      await client.query('ROLLBACK');
      return res.json({ joined: true, already: true, message: T.joined });
    }
    const countRes = await client.query(
      'SELECT COUNT(*)::int AS total FROM community_mission_participants WHERE community_mission_id = $1',
      [m.id]
    );
    if (Number(countRes.rows[0].total) >= Number(m.max_participants)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: T.full, code: 'full' });
    }
    await client.query(
      `INSERT INTO community_mission_participants (community_mission_id, user_id)
       VALUES ($1, $2) ON CONFLICT (community_mission_id, user_id) DO NOTHING`,
      [m.id, userId]
    );
    await client.query('COMMIT');
    res.status(201).json({ joined: true, already: false, message: T.joined });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    }
    fail(res, err);
  } finally {
    if (client) client.release();
  }
});

// ============================================
// REGISTRAR O DIA NA MARATONA
// POST /api/community-missions/:slug/:missionId/checkin
// Só quem ainda é membro da comunidade e participa, só em comunidade que não
// é só leitura, só dentro do período (em Lisboa), um por dia.
// O dia (data e número) sai do MESMO SQL do registro: na virada da meia-noite
// de Lisboa os dois não divergem, e fora do período nada é gravado.
// Sem texto: nada para o filtro de crise guardar.
// ============================================
router.post('/:slug/:missionId/checkin', auth, async (req, res) => {
  const userId = req.user.userId;
  const missionId = parseId(req.params.missionId);
  if (!missionId) return res.status(404).json({ error: T.notFound });
  let client;
  try {
    const community = await findCommunity(req.params.slug, userId);
    if (!community) return res.status(404).json({ error: T.notFound });
    // Quem saiu da comunidade não registra, mesmo que ainda conste na maratona.
    if (!community.is_member) return res.status(403).json({ error: T.notMemberCheckin, code: 'not_member' });
    if (isReadOnlyCommunity(community.slug)) {
      return res.status(403).json({ error: READ_ONLY_MESSAGE, code: 'read_only' });
    }
    const m = await findMarathon(missionId, community.id, userId);
    if (!m) return res.status(404).json({ error: T.notFound });
    if (!m.is_participant) return res.status(403).json({ error: T.notParticipant, code: 'not_participant' });
    const p = phase(m);
    if (p === 'upcoming') return res.status(409).json({ error: T.notStarted, code: 'not_started' });
    if (p === 'ended') return res.status(409).json({ error: T.ended, code: 'ended' });

    client = await db.connect();
    await client.query('BEGIN');
    // Data e número do dia no mesmo SQL, com o período conferido de novo
    // (relógio do banco). UNIQUE (maratona, pessoa, dia): o segundo não grava.
    const inserted = await client.query(
      `INSERT INTO community_marathon_checkins (community_mission_id, user_id, day_date, day_number)
       SELECT cm.id, $2, t.today, (t.today - cm.start_day + 1)
       FROM community_missions cm
       CROSS JOIN (SELECT ${TODAY_SQL} AS today) t
       WHERE cm.id = $1
         AND t.today BETWEEN cm.start_day AND cm.start_day + cm.duration_days - 1
       ON CONFLICT (community_mission_id, user_id, day_date) DO NOTHING
       RETURNING day_number, to_char(day_date, 'YYYY-MM-DD') AS day_date`,
      [m.id, userId]
    );
    if (inserted.rowCount !== 1) {
      await client.query('ROLLBACK');
      // Já registrou hoje, ou o período virou entre a leitura e o registro.
      const again = await findMarathon(m.id, community.id, userId);
      const now = again ? phase(again) : 'ended';
      if (now === 'upcoming') return res.status(409).json({ error: T.notStarted, code: 'not_started' });
      if (now === 'ended') return res.status(409).json({ error: T.ended, code: 'ended' });
      return res.status(409).json({ error: T.alreadyDone, code: 'already_done', day: Number(again.day_number) });
    }
    const day = Number(inserted.rows[0].day_number);
    const coinsEarned = await onMarathonDayDone(client, {
      userId, marathonId: m.id, day, dayDate: inserted.rows[0].day_date
    });
    await client.query('COMMIT');
    res.status(201).json({ done: true, day, coins_earned: coinsEarned, message: T.done });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    }
    fail(res, err);
  } finally {
    if (client) client.release();
  }
});

module.exports = router;
module.exports.onMarathonDayDone = onMarathonDayDone;
