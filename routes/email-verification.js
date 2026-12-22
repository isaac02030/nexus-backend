// ============================================
// NEXUS — Confirmar e-mail (senha por e-mail, PR 2 de 4; reunião 14)
// POST /api/users/email/verify-request  (com sessão)  → envia o link
// POST /api/users/email/verify          (com sessão) Body: { token } → confirma
//
// Confirmar exige a sessão da PRÓPRIA pessoa (achado do Argos no #95): quem
// recebeu o link por engano não tem a senha e não confirma a conta alheia.
// Sem sessão: 401 login_to_verify (a página guarda o token, pede para
// entrar e confirma com um toque). Sessão de outra pessoa: link inválido.
//
// Precisa da migração 028 (users.email_verified_at) e de RESEND_API_KEY.
// Sem a chave: 503 (email_unavailable) e nada é enviado. Sem a 028: 503.
// O token vai depois do # no link (lib/email-templates.js). Nada de e-mail,
// token ou link no log. Limites em lib/email-limits.js.
// ============================================

const express = require('express');
const { db } = require('../lib/db');
const auth = require('../middleware/auth');
const { sendEmail, emailConfigured } = require('../lib/email');
const { emitirToken, lerToken, mesmoEmail } = require('../lib/email-token');
const { verifyEmailMessage } = require('../lib/email-templates');
const { consumeSend, consumeVerify, clientIp } = require('../lib/email-limits');

const router = express.Router();

const UNAVAILABLE = 'Não deu para enviar o e-mail agora. Tente de novo mais tarde.';
const TOO_MANY = 'Muitos pedidos de e-mail. Tente de novo mais tarde.';
const INVALID_LINK = 'Este link não vale mais. Peça um novo em Ajustes.';
const VERIFY_UNAVAILABLE = 'Não deu para confirmar agora. Tente de novo em instantes.';
const LOGIN_TO_VERIFY = 'Entre na sua conta para confirmar o e-mail.';
const SESSION_ENDED = { error: 'Sessão encerrada. Entre de novo.', code: 'session_ended' };

const EMAIL_STATE_SQL =
  `SELECT id, email, (to_jsonb(users) ? 'email_verified_at') AS has_column,
          (to_jsonb(users) ->> 'email_verified_at') IS NOT NULL AS verified
   FROM users WHERE id = $1`;

function tooMany(res, retryAfter) {
  res.set('Retry-After', String(retryAfter));
  return res.status(429).json({ error: TOO_MANY, code: 'too_many_requests' });
}

router.post('/email/verify-request', auth, async (req, res) => {
  if (!emailConfigured()) return res.status(503).json({ error: UNAVAILABLE, code: 'email_unavailable' });
  let usuario;
  try {
    const r = await db.query(EMAIL_STATE_SQL, [req.user.userId]);
    usuario = r.rows[0];
  } catch (err) {
    return res.status(503).json({ error: UNAVAILABLE, code: 'email_unavailable' });
  }
  if (!usuario) return res.status(401).json(SESSION_ENDED);
  if (usuario.has_column !== true) return res.status(503).json({ error: UNAVAILABLE, code: 'email_unavailable' });
  if (usuario.verified === true) return res.json({ sent: false, email_verified: true });

  const limite = consumeSend(usuario.id, clientIp(req), usuario.email);
  if (!limite.ok) return tooMany(res, limite.retryAfter);

  const enviado = await sendEmail({ to: usuario.email, ...verifyEmailMessage(emitirToken(usuario)) });
  if (!enviado.ok) return res.status(503).json({ error: UNAVAILABLE, code: 'email_unavailable' });
  return res.json({ sent: true, email_verified: false });
});

// Sem cabeçalho de sessão: código próprio, para a página pedir o login.
// Com cabeçalho: o auth de sempre (sessão vencida = session_ended).
function sessionToVerify(req, res, next) {
  if (!req.headers['authorization']) {
    return res.status(401).json({ error: LOGIN_TO_VERIFY, code: 'login_to_verify' });
  }
  return auth(req, res, next);
}

router.post('/email/verify', (req, res, next) => {
  const limite = consumeVerify(clientIp(req));
  if (!limite.ok) return tooMany(res, limite.retryAfter);
  return next();
}, sessionToVerify, async (req, res) => {
  const dado = lerToken(req.body && req.body.token);
  // Token de outra pessoa que não a da sessão: a mesma resposta de link inválido.
  if (!dado || dado.userId !== Number(req.user.userId)) {
    return res.status(400).json({ error: INVALID_LINK, code: 'invalid_token' });
  }

  try {
    const r = await db.query(EMAIL_STATE_SQL, [dado.userId]);
    const usuario = r.rows[0];
    // Conta que não existe e e-mail trocado: a mesma resposta de link vencido.
    if (!usuario || !mesmoEmail(dado, usuario.email)) {
      return res.status(400).json({ error: INVALID_LINK, code: 'invalid_token' });
    }
    if (usuario.has_column !== true) return res.status(503).json({ error: VERIFY_UNAVAILABLE, code: 'verify_unavailable' });
    // Grava só se o e-mail ainda for o mesmo que foi lido (troca ao mesmo
    // tempo não confirma o e-mail novo). Repetir: mesma resposta.
    const u = await db.query(
      `UPDATE users SET email_verified_at = COALESCE(email_verified_at, NOW())
       WHERE id = $1 AND email = $2
       RETURNING id`,
      [usuario.id, usuario.email]
    );
    if (!u.rows.length) return res.status(400).json({ error: INVALID_LINK, code: 'invalid_token' });
    return res.json({ email_verified: true });
  } catch (err) {
    return res.status(503).json({ error: VERIFY_UNAVAILABLE, code: 'verify_unavailable' });
  }
});

module.exports = router;
