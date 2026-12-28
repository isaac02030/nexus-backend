// ============================================
// NEXUS — Grande Irmão do Duo (servidor)
//
// Decisões do dono do projeto de 07/12: «Sim nas 3» (aceite próprio, apagar,
// limite somado) e as frases do bloco A. Spec da Clara e proposta legal do
// Pirro (privados do conselho). Migração 023 (NÃO aplicada): antes dela,
// toda rota daqui responde 503 calmo e o Solo segue igual.
//
// Rotas (montadas em /api/assistant/duo, todas com login):
//   GET    /:missionId          → { consent, consent_version, uses_left, daily_limit }
//   POST   /:missionId/consent  → body { consent: true }: aceite próprio
//   DELETE /:missionId/consent  → retira o aceite e apaga as notas da pessoa
//   POST   /:missionId/ask      → body { question }: pergunta para os dois
//   GET    /:missionId/notes    → ?before=<id>: 20 notas, da mais nova à
//                                 mais antiga, e next_before
//
// Quem pode: só as duas pessoas do Duo por convite ATIVO (a mesma missão,
// lib/duo-assistant.js). Quem não participa (ou já saiu): 404, sem dizer se
// a missão existe. Participante de missão sem Duo ativo: 409 duo_inactive.
// Rival: 409 rival_not_supported («O Grande Irmão ainda não acompanha o
// Rival.»).
//
// Pergunta, nesta ordem:
// 1. texto válido (string; enorme recusado sem filtrar);
// 2. FILTRO DE CRISE na pergunta (o geral e o de transtorno alimentar), antes
//    de tudo: com alerta, nada vai à IA, nada é gravado, nada vai ao parceiro
//    nem ao log, e não gasta resposta. Só quem perguntou vê a ajuda;
// 3. tamanho (até 500), missão (404), campos livres do contrato no filtro;
// 4. Duo ativo (409), aceite próprio deste par (403 duo_consent_required);
// 5. sem chave ou limite do dia: resposta reserva, que NÃO vai às notas;
// 6. IA. A resposta passa pelo filtro de novo; com alerta, nada é gravado e
//    a vaga volta;
// 7. grava pergunta + resposta nas notas da dupla, conferindo de novo (na
//    mesma instrução) que o par, a missão e o aceite continuam valendo.
//
// Limite: 4 respostas por pessoa por dia SOMANDO Solo e Duo (o mesmo
// contador de routes/assistant.js). Cada um vê só o seu.
//
// O que vai à IA: só o contrato da missão (os mesmos campos que os dois já
// veem na missão; nunca a descrição nem o «quando e onde», que são só do
// dono) e a pergunta atual. Nada de notas da dupla, nada do
// parceiro, nada da memória do Solo, nenhuma nota do check-in.
// ============================================

const express = require('express');
const { db } = require('../lib/db');
const auth = require('../middleware/auth');
const { checkCheckinNote, crisisResponseFields } = require('../lib/eating-filter');
const { pausarAvisosPorCrise } = require('../lib/reminder-pause');
const { tooLongToFilter } = require('../lib/note-limit');
const { denySuspended } = require('../lib/suspension');
const { missionDayContext, isFreeDay } = require('../lib/mission-today');
const { deviceTimezoneFromRequest } = require('../lib/reminder-schedule');
const { hideCommitmentWindow } = require('../lib/mission-public');
const {
  DUO_ASSISTANT_CONSENT_VERSION,
  DUO_NOTES_PAGE_SIZE,
  DUO_QUESTION_MAX,
  isMissingSchema
} = require('../lib/duo-assistant');
const assistant = require('./assistant');

const router = express.Router();

// Frases aprovadas em 07/12 (bloco A).
const DUO_INACTIVE_MESSAGE = 'O Grande Irmão da dupla só funciona enquanto o Duo estiver ativo.';
const RIVAL_NOT_SUPPORTED_MESSAGE = 'O Grande Irmão ainda não acompanha o Rival.';
// Frases já existentes no assistente Solo.
const QUESTION_EMPTY_MESSAGE = 'Escreva uma pergunta sobre a missão.';
const QUESTION_TOO_LONG_MESSAGE = 'A pergunta ficou longa demais.';
const NOT_FOUND_MESSAGE = 'Missão não encontrada.';
const SERVER_ERROR_MESSAGE = 'Não foi possível gerar uma resposta agora. Tente de novo daqui a pouco.';
// Frases novas, para o sim do dono do projeto (o site mostra a tela de
// aceite antes; estas só aparecem se algo sair da ordem).
const CONSENT_REQUIRED_MESSAGE = 'Antes da primeira pergunta, aceite que a sua dupla veja as suas perguntas e as respostas.';
const CONSENT_BODY_MESSAGE = 'Marque a caixa para aceitar e toque em Continuar.';
const UNAVAILABLE_MESSAGE = 'O Grande Irmão da dupla ainda não está disponível. Tente de novo mais tarde.';
const NOTES_ERROR_MESSAGE = 'Não foi possível carregar as notas da dupla. Tente de novo.';
const CONSENT_ERROR_MESSAGE = 'Não foi possível salvar. Tente de novo.';

const CRISIS_RANK = { alto: 2, medio: 1 };
const MISSION_FREE_TEXT_FIELDS = [
  'title', 'daily_minimum', 'commitment_window', 'why_it_matters', 'fallback_plan',
  'study_focus', 'study_current_stage', 'study_target_outcome', 'subject', 'context'
];

// Id: inteiro positivo que cabe num INTEGER do Postgres.
function parseId(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/.test(value)) return null;
  const id = Number(value);
  return id <= 2147483647 ? id : null;
}

// Cursor das notas: id (BIGSERIAL) como texto, sem perder precisão.
function parseCursor(value) {
  if (value === undefined) return { ok: true, value: null };
  if (typeof value !== 'string' || !/^[1-9]\d{0,17}$/.test(value)) return { ok: false };
  return { ok: true, value };
}

// O pior nível entre o filtro geral e o de transtorno alimentar.
function worstCheck(texts) {
  let worst = null;
  for (const text of texts) {
    if (typeof text !== 'string' || !text.trim()) continue;
    const found = checkCheckinNote(text);
    if (!found || found.level === 'aviso') continue;
    if (!worst || (CRISIS_RANK[found.level] || 0) > (CRISIS_RANK[worst.level] || 0)) worst = found;
    if (worst.level === 'alto') break;
  }
  return worst;
}

function crisisReply(res, check, userId, message = assistant.ASSISTANT_CRISIS_MESSAGE) {
  return res.json({
    answer: message,
    message,
    source: 'crisis',
    model: null,
    fallback_reason: null,
    saved: false,
    uses_left: assistant.usage.left(userId),
    ...crisisResponseFields(check)
  });
}

const MISSION_SQL = `SELECT m.*,
          EXISTS (
            SELECT 1 FROM mission_matches mm
            WHERE mm.status = 'active'
              AND (mm.mission_a_id = m.id OR mm.mission_b_id = m.id)
          ) AS matched,
          (m.ends_at IS NOT NULL AND m.ends_at <= NOW()) AS past_end
   FROM missions m
   WHERE m.id = $1
     AND (m.user_id = $2 OR m.partner_id = $2)
   LIMIT 1`;

// null = pode; senão { status, body }.
function duoProblem(mission) {
  if (!mission) return { status: 404, body: { error: NOT_FOUND_MESSAGE } };
  if (mission.mode === 'rival') {
    return { status: 409, body: { error: RIVAL_NOT_SUPPORTED_MESSAGE, code: 'rival_not_supported' } };
  }
  const active = mission.status === 'active'
    && mission.mode === 'parceiro'
    && mission.partner_id != null
    && mission.pair_started_at != null
    && mission.matched !== true
    // Fim da missão = ends_at (relógio do banco), mesmo com status 'active'.
    && mission.past_end !== true;
  if (!active) return { status: 409, body: { error: DUO_INACTIVE_MESSAGE, code: 'duo_inactive' } };
  return null;
}

async function loadMission(missionId, userId) {
  const result = await db.query(MISSION_SQL, [missionId, userId]);
  return result.rows[0] || null;
}

// O aceite deste par (mesmo pair_started_at da missão), ou null.
async function consentFor(missionId, userId) {
  const result = await db.query(
    `SELECT c.version, c.consented_at
     FROM duo_assistant_consents c
     JOIN missions m ON m.id = c.mission_id
     WHERE c.mission_id = $1 AND c.user_id = $2
       AND c.pair_started_at = m.pair_started_at
     LIMIT 1`,
    [missionId, userId]
  );
  return result.rows[0] || null;
}

function consentPayload(row) {
  return {
    choice: row ? 'yes' : null,
    decided_at: row && row.consented_at ? new Date(row.consented_at).toISOString() : null,
    version: row ? row.version : null
  };
}

function unavailable(res) {
  return res.status(503).json({ error: UNAVAILABLE_MESSAGE, code: 'duo_assistant_unavailable' });
}

// O prompt do Duo: o do Solo com o mesmo contrato, sem memória e sem notas,
// e um começo próprio (os dois leem a resposta).
const SOLO_INTRO = 'Você é o Grande Irmão do Nexus: o companheiro de quem perdeu o parceiro de estudo ou de treino e precisa de alguém para não parar. Você acompanha esta missão de 30 dias no lugar do amigo que parou.';
const DUO_INTRO = 'Você é o Grande Irmão do Nexus numa missão em dupla. Duas pessoas fazem esta missão juntas, e a pergunta e a sua resposta ficam visíveis para as duas. Responda só ao que foi perguntado; não comente a vida pessoal de ninguém nem cite nomes.';

function buildDuoMissionContext(mission, question, { freeDay = false } = {}) {
  // O «onde» do contrato é dado pessoal do dono: no Duo, o contexto não leva a
  // janela, senão a resposta poderia contá-la ao parceiro (Orfeu, 13/12). A
  // descrição segue a mesma regra, inclusive quando é o dono quem pergunta: a
  // resposta fica nas notas que os dois leem.
  const prompt = assistant.buildMissionContext(mission, question, '', [], { freeDay, semJanela: true, semDescricao: true });
  if (!prompt.includes(SOLO_INTRO)) throw new Error('O começo do prompt do Solo mudou: ajuste o do Duo.');
  return prompt.replace(SOLO_INTRO, DUO_INTRO);
}

function noteView(row) {
  return {
    id: String(row.id),
    mine: row.mine === true,
    question: row.question,
    answer: row.answer,
    created_at: row.created_at ? new Date(row.created_at).toISOString() : null
  };
}

// ---------- Estado: aceite e respostas que restam ----------
router.get('/:missionId', auth, async (req, res) => {
  const userId = req.user.userId;
  const missionId = parseId(req.params.missionId);
  if (!missionId) return res.status(404).json({ error: NOT_FOUND_MESSAGE });
  try {
    const mission = await loadMission(missionId, userId);
    const problem = duoProblem(mission);
    if (problem) return res.status(problem.status).json(problem.body);
    const consent = await consentFor(missionId, userId);
    return res.json({
      mission_id: missionId,
      consent: consentPayload(consent),
      consent_version: DUO_ASSISTANT_CONSENT_VERSION,
      uses_left: assistant.usage.left(userId),
      daily_limit: assistant.ASSISTANT_DAILY_LIMIT
    });
  } catch (err) {
    if (isMissingSchema(err)) return unavailable(res);
    return res.status(500).json({ error: NOTES_ERROR_MESSAGE });
  }
});

// ---------- Aceite próprio ----------
router.post('/:missionId/consent', auth, async (req, res) => {
  const userId = req.user.userId;
  const missionId = parseId(req.params.missionId);
  if (!missionId) return res.status(404).json({ error: NOT_FOUND_MESSAGE });
  // Ação afirmativa: só true de verdade vale como sim.
  if (!req.body || req.body.consent !== true) {
    return res.status(400).json({ error: CONSENT_BODY_MESSAGE, code: 'consent_invalid' });
  }
  try {
    const mission = await loadMission(missionId, userId);
    const problem = duoProblem(mission);
    if (problem) return res.status(problem.status).json(problem.body);
    // Grava com a hora do servidor e o par atual, conferindo na mesma
    // instrução que a pessoa ainda está neste Duo ativo.
    const result = await db.query(
      `INSERT INTO duo_assistant_consents (mission_id, user_id, pair_started_at, version, consented_at)
       SELECT m.id, $2::int, m.pair_started_at, $3::varchar(40), NOW()
       FROM missions m
       WHERE m.id = $1::int
         AND (m.user_id = $2::int OR m.partner_id = $2::int)
         AND m.status = 'active' AND m.mode = 'parceiro'
         AND m.partner_id IS NOT NULL AND m.pair_started_at IS NOT NULL
         AND (m.ends_at IS NULL OR m.ends_at > NOW())
         AND NOT EXISTS (
           SELECT 1 FROM mission_matches mm
           WHERE mm.status = 'active' AND (mm.mission_a_id = m.id OR mm.mission_b_id = m.id)
         )
       ON CONFLICT (mission_id, user_id)
       DO UPDATE SET pair_started_at = EXCLUDED.pair_started_at,
                     version = EXCLUDED.version,
                     consented_at = NOW()
       RETURNING version, consented_at`,
      [missionId, userId, DUO_ASSISTANT_CONSENT_VERSION]
    );
    if (!result.rows[0]) return res.status(409).json({ error: DUO_INACTIVE_MESSAGE, code: 'duo_inactive' });
    return res.json({ consent: consentPayload(result.rows[0]), consent_version: DUO_ASSISTANT_CONSENT_VERSION });
  } catch (err) {
    if (isMissingSchema(err)) return unavailable(res);
    return res.status(500).json({ error: CONSENT_ERROR_MESSAGE });
  }
});

// ---------- Retirar o aceite: apaga o aceite e as notas da pessoa ----------
// Vale com o Duo ativo ou não, para quem ainda participa da missão.
router.delete('/:missionId/consent', auth, async (req, res) => {
  const userId = req.user.userId;
  const missionId = parseId(req.params.missionId);
  if (!missionId) return res.status(404).json({ error: NOT_FOUND_MESSAGE });
  let client;
  try {
    const mission = await loadMission(missionId, userId);
    if (!mission) return res.status(404).json({ error: NOT_FOUND_MESSAGE });
    client = await db.connect();
    await client.query('BEGIN');
    const notes = await client.query(
      'DELETE FROM duo_assistant_notes WHERE mission_id = $1 AND author_id = $2',
      [missionId, userId]
    );
    await client.query(
      'DELETE FROM duo_assistant_consents WHERE mission_id = $1 AND user_id = $2',
      [missionId, userId]
    );
    await client.query('COMMIT');
    return res.json({ consent: consentPayload(null), notes_deleted: notes.rowCount || 0 });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) { /* nada */ } }
    if (isMissingSchema(err)) return unavailable(res);
    return res.status(500).json({ error: CONSENT_ERROR_MESSAGE });
  } finally {
    if (client) client.release();
  }
});

// ---------- Pergunta para os dois ----------
router.post('/:missionId/ask', auth, async (req, res) => {
  const userId = req.user.userId;
  const missionId = parseId(req.params.missionId);
  const raw = req.body ? req.body.question : undefined;

  if (typeof raw !== 'string' || !raw.trim()) {
    return res.status(400).json({ error: QUESTION_EMPTY_MESSAGE, code: 'question_invalid' });
  }
  // Texto enorme: recusado sem passar pelo filtro (nada lido nem gravado).
  if (tooLongToFilter(raw)) return res.status(400).json({ error: QUESTION_TOO_LONG_MESSAGE, code: 'question_too_long' });
  const question = raw.trim();

  // Crise antes de tudo (antes até do banco): nada vai à IA nem às notas.
  const questionCheck = worstCheck([question]);
  if (questionCheck) await pausarAvisosPorCrise(db, req.user.userId);
  if (questionCheck) return crisisReply(res, questionCheck, userId);

  if ([...question].length > DUO_QUESTION_MAX) {
    return res.status(400).json({ error: QUESTION_TOO_LONG_MESSAGE, code: 'question_too_long' });
  }
  if (!missionId) return res.status(404).json({ error: NOT_FOUND_MESSAGE });

  try {
    // Sem o que é só do dono: o alerta num texto privado dele não aparece para
    // o parceiro. Para o dono, o filtro continua olhando todos os campos.
    const mission = hideCommitmentWindow(await loadMission(missionId, userId), userId);
    if (!mission) return res.status(404).json({ error: NOT_FOUND_MESSAGE });

    // Os campos livres do contrato passam pelo filtro.
    const fieldsCheck = worstCheck(MISSION_FREE_TEXT_FIELDS.map((f) => mission[f]));
    if (fieldsCheck) return crisisReply(res, fieldsCheck, userId);
    if (await denySuspended(req, res)) return;

    const problem = duoProblem(mission);
    if (problem) return res.status(problem.status).json(problem.body);

    const consent = await consentFor(missionId, userId);
    if (!consent) {
      return res.status(403).json({
        error: CONSENT_REQUIRED_MESSAGE,
        code: 'duo_consent_required',
        consent_version: DUO_ASSISTANT_CONSENT_VERSION
      });
    }

    let freeDay = false;
    try {
      freeDay = isFreeDay(await missionDayContext(mission, userId, db, new Date(), deviceTimezoneFromRequest(req)));
    } catch (err) {
      freeDay = false;
    }

    // A resposta reserva não é da IA: não vai às notas e não gasta resposta.
    const fallback = (reason, usesLeft) => res.json({
      answer: assistant.buildLocalAssistantFallback(mission, [], question, { reason, freeDay }),
      source: 'fallback',
      model: null,
      fallback_reason: reason,
      saved: false,
      uses_left: usesLeft
    });

    if (!process.env.ANTHROPIC_API_KEY) return fallback('missing_api_key', assistant.usage.left(userId));
    if (assistant.usage.current(userId) >= assistant.ASSISTANT_DAILY_LIMIT) return fallback('daily_limit', 0);

    const prompt = buildDuoMissionContext(mission, question, { freeDay });
    // Reserva a vaga antes da chamada (o mesmo contador do Solo).
    assistant.usage.register(userId);
    let result;
    try {
      result = await assistant.callModel(prompt);
    } catch (aiErr) {
      assistant.usage.giveBack(userId);
      console.error('Duo assistant AI error:', assistant.errorKind(aiErr), aiErr && aiErr.status ? aiErr.status : '');
      return fallback(assistant.isAuthProblem(aiErr) ? 'missing_api_key' : 'ai_unavailable', assistant.usage.left(userId));
    }

    // A resposta também passa pelo filtro: com alerta, nada é gravado.
    const answerCheck = worstCheck([result.text]);
    if (answerCheck) {
      assistant.usage.giveBack(userId);
      // Mesma regra do Solo (Isaac, 22/12): pausa só de quem perguntou e a
      // frase de «resposta não mostrada» (a pergunta foi enviada).
      await pausarAvisosPorCrise(db, userId);
      return crisisReply(res, answerCheck, userId, assistant.ASSISTANT_ANSWER_CRISIS_MESSAGE);
    }

    // Suspensa durante a chamada: a nota não aparece para a dupla.
    if (await denySuspended(req, res, db)) return;

    // Grava conferindo de novo, na mesma instrução, o par, a missão e o
    // aceite (alguém pode ter saído durante a chamada).
    let saved = null;
    let saveFailed = false;
    try {
      const insert = await db.query(
        `INSERT INTO duo_assistant_notes (mission_id, pair_started_at, author_id, question, answer)
         SELECT m.id, m.pair_started_at, $2::int, $3::text, $4::text
         FROM missions m
         WHERE m.id = $1::int
           AND (m.user_id = $2::int OR m.partner_id = $2::int)
           AND m.status = 'active' AND m.mode = 'parceiro'
           AND m.partner_id IS NOT NULL AND m.pair_started_at IS NOT NULL
           AND (m.ends_at IS NULL OR m.ends_at > NOW())
           AND NOT EXISTS (
             SELECT 1 FROM mission_matches mm
             WHERE mm.status = 'active' AND (mm.mission_a_id = m.id OR mm.mission_b_id = m.id)
           )
           AND EXISTS (
             SELECT 1 FROM duo_assistant_consents c
             WHERE c.mission_id = m.id AND c.user_id = $2::int
               AND c.pair_started_at = m.pair_started_at
           )
         RETURNING id, created_at`,
        [missionId, userId, question, result.text]
      );
      saved = insert.rows[0] || null;
    } catch (err) {
      // Sem texto no log: só o código. A resposta ainda sai para quem perguntou.
      saveFailed = true;
      console.error('Duo assistant note save error:', (err && (err.code || err.name)) || 'unknown');
    }

    return res.json({
      answer: result.text,
      source: 'ai',
      model: result.model,
      fallback_reason: null,
      saved: Boolean(saved),
      ...(saved ? {
        note: noteView({ id: saved.id, mine: true, question, answer: result.text, created_at: saved.created_at })
      } : saveFailed
        // Falha ao gravar (resposta longa demais para a nota, banco): código
        // próprio e a mensagem genérica que já existe, sem frase nova.
        ? { code: 'duo_note_save_failed', message: SERVER_ERROR_MESSAGE }
        // O par, a missão ou o aceite deixaram de valer durante a chamada.
        : { code: 'duo_inactive', message: DUO_INACTIVE_MESSAGE }),
      uses_left: assistant.usage.left(userId)
    });
  } catch (err) {
    if (isMissingSchema(err)) return unavailable(res);
    console.error('Duo assistant error:', (err && (err.code || err.name)) || 'unknown');
    return res.status(500).json({ error: 'assistant_failed', message: SERVER_ERROR_MESSAGE });
  }
});

// ---------- Notas da dupla ----------
router.get('/:missionId/notes', auth, async (req, res) => {
  const userId = req.user.userId;
  const missionId = parseId(req.params.missionId);
  if (!missionId) return res.status(404).json({ error: NOT_FOUND_MESSAGE });
  const cursor = parseCursor(req.query.before);
  if (!cursor.ok) return res.status(400).json({ error: NOTES_ERROR_MESSAGE, code: 'cursor_invalid' });
  try {
    const mission = await loadMission(missionId, userId);
    const problem = duoProblem(mission);
    if (problem) return res.status(problem.status).json(problem.body);
    // Só as notas deste par: mesmo início de par e autor ainda no par.
    // Sem o id de quem escreveu: só «mine».
    const result = await db.query(
      `SELECT n.id, (n.author_id = $2) AS mine, n.question, n.answer, n.created_at
       FROM duo_assistant_notes n
       JOIN missions m ON m.id = n.mission_id
       WHERE n.mission_id = $1
         AND n.pair_started_at = m.pair_started_at
         AND (n.author_id = m.user_id OR n.author_id = m.partner_id)
         AND ($3::bigint IS NULL OR n.id < $3::bigint)
       ORDER BY n.id DESC
       LIMIT $4`,
      [missionId, userId, cursor.value, DUO_NOTES_PAGE_SIZE + 1]
    );
    const rows = result.rows.slice(0, DUO_NOTES_PAGE_SIZE);
    const more = result.rows.length > DUO_NOTES_PAGE_SIZE;
    return res.json({
      mission_id: missionId,
      notes: rows.map(noteView),
      next_before: more && rows.length ? String(rows[rows.length - 1].id) : null
    });
  } catch (err) {
    if (isMissingSchema(err)) return unavailable(res);
    return res.status(500).json({ error: NOTES_ERROR_MESSAGE });
  }
});

module.exports = router;
module.exports.buildDuoMissionContext = buildDuoMissionContext;
module.exports.DUO_INACTIVE_MESSAGE = DUO_INACTIVE_MESSAGE;
module.exports.RIVAL_NOT_SUPPORTED_MESSAGE = RIVAL_NOT_SUPPORTED_MESSAGE;
module.exports.CONSENT_REQUIRED_MESSAGE = CONSENT_REQUIRED_MESSAGE;
module.exports.UNAVAILABLE_MESSAGE = UNAVAILABLE_MESSAGE;
