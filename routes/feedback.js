// ============================================
// OPINIÕES DE QUEM USA O NEXUS (Parte 8, 13/12)
//
// POST /api/feedback               (com login) envia uma opinião
// POST /api/feedback/ai-report     (com login) denuncia uma resposta da IA (E2)
// GET  /api/feedback/admin         (só admin) lista as mais novas
// DELETE /api/feedback/admin/:id   (só admin) apaga uma opinião
//
// Regras:
// - Filtro de crise antes de tudo: com alerta, nada é gravado e a ajuda aparece.
// - Texto até 1000 letras, sempre texto puro.
// - 5 por pessoa por dia (429 calmo).
// - Nada daqui vai à Anthropic nem ao Grande Irmão: esta rota não importa a IA.
// - A rotina apaga o que passar de 180 dias (sweepFeedback).
// - A tabela vem da migração 024: sem ela, 503 calmo.
//
// Denúncia de resposta da IA (E2, Isaac 22/12; plano do Vitrúvio):
// - Mesma tabela, sem migração: kind 'problema', texto «[IA] motivo: trecho».
// - Guarda só o motivo e até 800 letras da resposta. Nada da pergunta, da
//   missão, do parceiro ou do modo (campos extras são ignorados).
// - ⚠️ Crise ou transtorno alimentar no trecho: guarda só o motivo, sem texto,
//   e a resposta leva crisis para o site mostrar a ajuda. Não pausa avisos
//   (o texto é da IA, não da pessoa).
// - 10 por pessoa em 24 h, contadas à parte das 5 opiniões, mesma trava.
// - Apagadas em 90 dias (as opiniões seguem 180).
// - Não dá para provar que o trecho veio da IA: é texto não confiável
//   (o Pulso já mostra com textContent).
// ============================================

const express = require('express');
const auth = require('../middleware/auth');
const { ensureAdmin } = require('../lib/admin');
const { classifyNote } = require('../lib/crisis-filter');
const { pausarAvisosPorCrise } = require('../lib/reminder-pause');
const { noteLength, tooLongToFilter } = require('../lib/note-limit');
const { checkCheckinNote } = require('../lib/eating-filter');
const { db } = require('../lib/db');

const router = express.Router();

const FEEDBACK_MAX = 1000;
const FEEDBACK_POR_DIA = 5;
const FEEDBACK_DIAS = 180;
const KINDS = ['sugestao', 'problema', 'elogio'];

const FEEDBACK_TOO_LONG_MESSAGE = `A opinião passou de ${FEEDBACK_MAX} letras. Encurte um pouco e envie de novo.`;
const FEEDBACK_EMPTY_MESSAGE = 'Escreva a sua opinião antes de enviar.';
const FEEDBACK_KIND_MESSAGE = 'Escolha sugestão, problema, elogio ou nenhum.';
const FEEDBACK_CRISIS_MESSAGE = 'A opinião não foi enviada. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';
const FEEDBACK_LIMIT_MESSAGE = 'Você já mandou 5 opiniões hoje. Amanhã pode mandar mais.';
const FEEDBACK_UNAVAILABLE_MESSAGE = 'Ainda não dá para enviar opiniões. Tente de novo mais tarde.';
const FEEDBACK_SENT_MESSAGE = 'Recebido. Obrigado.';
const FEEDBACK_NOT_FOUND = 'Opinião não encontrada.';
const FEEDBACK_RESERVED_MESSAGE = 'A opinião não pode começar com [IA]. Tire esse começo e envie de novo.';

const AI_REPORT_PREFIX = '[IA]';
const AI_REPORT_LIKE = '[IA]%';
const AI_REPORT_REASONS = ['ofensiva', 'perigosa', 'errada', 'outra'];
const AI_REPORT_EXCERPT_MAX = 800;
const AI_REPORT_ANSWER_MAX = 12000;
const AI_REPORT_POR_DIA = 10;
const AI_REPORT_DIAS = 90;
const AI_REPORT_REASON_MESSAGE = 'Escolha um motivo: ofensiva, perigosa, errada ou outra.';
const AI_REPORT_ANSWER_MESSAGE = 'Não encontramos a resposta para denunciar. Feche e tente de novo.';
const AI_REPORT_LIMIT_MESSAGE = 'Você já mandou 10 denúncias hoje. Amanhã pode mandar mais.';
const AI_REPORT_SENT_MESSAGE = 'Denúncia recebida. Obrigado por avisar.';
const AI_REPORT_CRISIS_MESSAGE = 'Denúncia recebida. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';
const AI_REPORT_ERROR_MESSAGE = 'Não foi possível enviar a denúncia agora. Tente de novo daqui a pouco.';

function isMissingSchema(err) {
  return !!err && (err.code === '42P01' || err.code === '42703');
}

// Apaga opiniões com mais de 180 dias e denúncias da IA com mais de 90.
// Roda a cada envio, na lista do admin e de hora em hora (e no teste, direto).
async function sweepFeedback(dbLike) {
  const alvo = dbLike || db;
  try {
    const res = await alvo.query(
      `DELETE FROM feedback WHERE created_at < NOW() - make_interval(days => $1)
          OR (texto LIKE $3 AND created_at < NOW() - make_interval(days => $2))`,
      [FEEDBACK_DIAS, AI_REPORT_DIAS, AI_REPORT_LIKE]
    );
    return res && typeof res.rowCount === 'number' ? res.rowCount : 0;
  } catch (err) {
    if (!isMissingSchema(err)) console.error('Limpeza das opiniões falhou:', err && err.code ? err.code : 'erro');
    return 0;
  }
}

router.post('/', auth, async (req, res) => {
  const userId = req.user.userId;
  const corpo = req.body && typeof req.body === 'object' ? req.body : {};
  const raw = typeof corpo.texto === 'string' ? corpo.texto : '';
  const kind = corpo.kind == null || corpo.kind === '' ? null : String(corpo.kind);

  if (tooLongToFilter(raw)) return res.status(400).json({ error: FEEDBACK_TOO_LONG_MESSAGE, code: 'feedback_too_long' });
  const crisis = classifyNote(raw);
  if (crisis) {
    // Crise pausa os avisos por 24 h (sem guardar o motivo; falha não quebra o envio).
    await pausarAvisosPorCrise(db, userId);
    return res.status(200).json({ saved: false, crisis: true, crisis_level: crisis, message: FEEDBACK_CRISIS_MESSAGE });
  }
  if (kind !== null && KINDS.indexOf(kind) === -1) return res.status(400).json({ error: FEEDBACK_KIND_MESSAGE, code: 'invalid_kind' });
  const texto = raw.trim();
  if (!texto) return res.status(400).json({ error: FEEDBACK_EMPTY_MESSAGE, code: 'feedback_empty' });
  // O começo [IA] é das denúncias (outra cota e outro prazo): opinião não usa.
  if (texto.slice(0, AI_REPORT_PREFIX.length).toUpperCase() === AI_REPORT_PREFIX) {
    return res.status(400).json({ error: FEEDBACK_RESERVED_MESSAGE, code: 'feedback_reserved_prefix' });
  }
  if (noteLength(texto) > FEEDBACK_MAX) return res.status(400).json({ error: FEEDBACK_TOO_LONG_MESSAGE, code: 'feedback_too_long' });

  let client = null;
  try {
    /* O limite fecha numa transação com trava por pessoa: dois envios ao mesmo
       tempo não passam de 5 (READ COMMITTED sozinho deixaria passar). */
    client = await db.connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [userId]);
    const conta = await client.query(
      `SELECT COUNT(*)::int AS n FROM feedback
       WHERE user_id = $1 AND created_at > NOW() - interval '24 hours' AND texto NOT LIKE $2`,
      [userId, AI_REPORT_LIKE]
    );
    if (conta.rows[0] && Number(conta.rows[0].n) >= FEEDBACK_POR_DIA) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error: FEEDBACK_LIMIT_MESSAGE, code: 'feedback_limit' });
    }
    const result = await client.query(
      'INSERT INTO feedback (user_id, kind, texto) VALUES ($1, $2, $3) RETURNING id',
      [userId, kind, texto]
    );
    await client.query('COMMIT');
    await sweepFeedback();
    return res.status(201).json({ saved: true, id: String(result.rows[0].id), message: FEEDBACK_SENT_MESSAGE });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (erroRollback) { /* nada a desfazer */ }
    }
    if (isMissingSchema(err)) return res.status(503).json({ error: FEEDBACK_UNAVAILABLE_MESSAGE, code: 'feedback_unavailable' });
    return res.status(500).json({ error: 'Não foi possível enviar a opinião agora. Tente de novo daqui a pouco.' });
  } finally {
    if (client) client.release();
  }
});

router.post('/ai-report', auth, async (req, res) => {
  const userId = req.user.userId;
  const corpo = req.body && typeof req.body === 'object' ? req.body : {};
  // Só estes dois campos são lidos; pergunta, missão etc. são ignorados.
  const reason = typeof corpo.reason === 'string' ? corpo.reason : '';
  const answer = typeof corpo.answer === 'string' ? corpo.answer : '';

  if (AI_REPORT_REASONS.indexOf(reason) === -1) {
    return res.status(400).json({ error: AI_REPORT_REASON_MESSAGE, code: 'invalid_reason' });
  }
  if (!answer.trim() || noteLength(answer) > AI_REPORT_ANSWER_MAX) {
    return res.status(400).json({ error: AI_REPORT_ANSWER_MESSAGE, code: 'invalid_answer' });
  }
  const trecho = [...answer.trim()].slice(0, AI_REPORT_EXCERPT_MAX).join('');
  const check = checkCheckinNote(trecho);
  const crisis = check && check.level !== 'aviso' ? check.level : null;
  const texto = crisis ? `${AI_REPORT_PREFIX} ${reason}` : `${AI_REPORT_PREFIX} ${reason}: ${trecho}`;

  let client = null;
  try {
    client = await db.connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [userId]);
    const conta = await client.query(
      `SELECT COUNT(*)::int AS n FROM feedback
       WHERE user_id = $1 AND created_at > NOW() - interval '24 hours' AND texto LIKE $2`,
      [userId, AI_REPORT_LIKE]
    );
    if (conta.rows[0] && Number(conta.rows[0].n) >= AI_REPORT_POR_DIA) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error: AI_REPORT_LIMIT_MESSAGE, code: 'ai_report_limit' });
    }
    const result = await client.query(
      'INSERT INTO feedback (user_id, kind, texto) VALUES ($1, $2, $3) RETURNING id',
      [userId, 'problema', texto]
    );
    await client.query('COMMIT');
    await sweepFeedback();
    if (crisis) {
      return res.status(201).json({ saved: true, id: String(result.rows[0].id), crisis: true, crisis_level: crisis, message: AI_REPORT_CRISIS_MESSAGE });
    }
    return res.status(201).json({ saved: true, id: String(result.rows[0].id), message: AI_REPORT_SENT_MESSAGE });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (erroRollback) { /* nada a desfazer */ }
    }
    if (isMissingSchema(err)) return res.status(503).json({ error: FEEDBACK_UNAVAILABLE_MESSAGE, code: 'feedback_unavailable' });
    // Sem log: nada do trecho vai para o console.
    return res.status(500).json({ error: AI_REPORT_ERROR_MESSAGE });
  } finally {
    if (client) client.release();
  }
});

// A lista do admin: sem e-mail na tela, só id curto, data, tipo e texto.
router.get('/admin', auth, async (req, res) => {
  if (!ensureAdmin(req, res)) return;
  try {
    /* A limpeza roda também aqui: não depende de alguém enviar opinião. */
    await sweepFeedback();
    const result = await db.query(
      `SELECT id, kind, texto, created_at FROM feedback ORDER BY created_at DESC, id DESC LIMIT 100`
    );
    res.json({
      feedback: result.rows.map((row) => ({
        id: String(row.id),
        kind: row.kind || '',
        texto: row.texto,
        created_at: row.created_at ? new Date(row.created_at).toISOString() : null
      }))
    });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: FEEDBACK_UNAVAILABLE_MESSAGE, code: 'feedback_unavailable' });
    res.status(500).json({ error: 'Erro ao listar opiniões.' });
  }
});

router.delete('/admin/:id', auth, async (req, res) => {
  if (!ensureAdmin(req, res)) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1 || id > Number.MAX_SAFE_INTEGER) return res.status(404).json({ error: FEEDBACK_NOT_FOUND });
  try {
    const result = await db.query('DELETE FROM feedback WHERE id = $1 RETURNING id', [id]);
    if (!result.rows[0]) return res.status(404).json({ error: FEEDBACK_NOT_FOUND });
    res.json({ deleted: true, id: String(result.rows[0].id) });
  } catch (err) {
    if (isMissingSchema(err)) return res.status(503).json({ error: FEEDBACK_UNAVAILABLE_MESSAGE, code: 'feedback_unavailable' });
    res.status(500).json({ error: 'Erro ao apagar opinião.' });
  }
});

module.exports = router;
module.exports.sweepFeedback = sweepFeedback;
module.exports.FEEDBACK_MAX = FEEDBACK_MAX;
module.exports.FEEDBACK_POR_DIA = FEEDBACK_POR_DIA;
module.exports.FEEDBACK_DIAS = FEEDBACK_DIAS;
module.exports.KINDS = KINDS;
module.exports.AI_REPORT_REASONS = AI_REPORT_REASONS;
module.exports.AI_REPORT_DIAS = AI_REPORT_DIAS;
module.exports.AI_REPORT_POR_DIA = AI_REPORT_POR_DIA;
module.exports.AI_REPORT_EXCERPT_MAX = AI_REPORT_EXCERPT_MAX;
