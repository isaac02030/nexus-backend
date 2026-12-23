// ============================================
// NEXUS — Esqueci a senha (senha por e-mail, PR 3 de 4; reunião 14)
// POST /api/users/forgot-password   Body: { email }            (sem sessão)
// POST /api/users/reset-password    Body: { token, password }  (sem sessão)
//
// Só vale para e-mail CONFIRMADO (email_verified_at, migração 028). Contas
// não confirmadas não contam; se houver mais de uma confirmada com o mesmo
// endereço, só a de grafia idêntica. Quem não confirmou segue com a chave.
// Limites do esqueci são próprios (lib/email-limits.js): nenhum contador é
// dividido com o confirmar, então nenhum 429 diz se a conta existe.
// forgot-password responde SEMPRE o mesmo, logo, antes de procurar a conta:
// o resto (procurar, limite por destinatário e cota diária do esqueci,
// enviar) roda depois da resposta. Assim resposta e tempo não dizem se a
// conta existe.
// A troca usa o mesmo caminho do #92: grava password_changed_at (sessões
// abertas param de valer). Token: lib/reset-token.js. Nada de e-mail,
// token ou link no log.
// ============================================

const express = require('express');
const bcrypt = require('bcryptjs');
const { db } = require('../lib/db');
const { sendEmail, emailConfigured } = require('../lib/email');
const { emitirTokenNovaSenha, lerTokenNovaSenha, tokenValePara } = require('../lib/reset-token');
const { resetPasswordMessage } = require('../lib/email-templates');
const { consumeForgotSend, consumeForgot, consumeReset, clientIp } = require('../lib/email-limits');
const { gravarNovaSenha } = require('../lib/password-sessions');
const { clearAttempts } = require('../lib/password-attempts');

const router = express.Router();

const FORGOT_OK = 'Se este e-mail estiver confirmado no Nexus, enviamos um link para criar uma senha nova. Confira a caixa de entrada e o spam.';
const UNAVAILABLE = 'Não deu para enviar o e-mail agora. Tente de novo mais tarde.';
const TOO_MANY = 'Muitos pedidos. Tente de novo mais tarde.';
const INVALID_EMAIL = 'Digite um e-mail válido.';
const INVALID_LINK = 'Este link não vale mais. Peça um novo na tela de entrar.';
const RESET_UNAVAILABLE = 'Não foi possível trocar a senha agora. Tente de novo em instantes.';
const PASSWORD_SHORT = 'A senha precisa ter pelo menos 6 caracteres.';
const PASSWORD_LONG = 'A senha pode ter no máximo 200 caracteres.';
const SAME_PASSWORD = 'Escolha uma senha diferente da atual.';
const RESET_OK = 'Senha trocada. Entre com a nova senha.';

// Só contas CONFIRMADAS com o endereço, sem diferença de maiúsculas e
// espaços (achado P1 do Argos no #96: um cadastro com outra grafia, não
// confirmado, não pode travar a recuperação da dona).
const FIND_SQL =
  `SELECT id, email, password, true AS verified
   FROM users
   WHERE lower(btrim(email)) = $1
     AND (to_jsonb(users) ->> 'email_verified_at') IS NOT NULL
   LIMIT 10`;
const BY_ID_SQL =
  `SELECT id, email, password,
          (to_jsonb(users) ->> 'email_verified_at') IS NOT NULL AS verified
   FROM users WHERE id = $1`;

function normalizar(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function emailValido(email) {
  return email.length > 0 && email.length <= 255 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function tooMany(res, retryAfter) {
  res.set('Retry-After', String(retryAfter));
  return res.status(429).json({ error: TOO_MANY, code: 'too_many_requests' });
}

// Mais de uma conta confirmada com o mesmo endereço normalizado: só a de
// grafia idêntica à digitada; sem idêntica, ninguém.
function escolherConta(linhas, digitado) {
  if (linhas.length === 1) return linhas[0];
  const iguais = linhas.filter((u) => String(u.email).trim() === digitado);
  return iguais.length === 1 ? iguais[0] : null;
}

// Depois da resposta. Nunca lança; log só com um motivo curto, sem dados.
async function enviarLinkSePuder(email, digitado) {
  try {
    const r = await db.query(FIND_SQL, [email]);
    if (r.rows.length === 0) return 'sem_conta';
    const usuario = escolherConta(r.rows, digitado);
    if (!usuario) {
      console.warn('Esqueci a senha: mais de uma conta confirmada sem grafia idêntica; nada enviado.');
      return 'ambiguo';
    }
    if (!usuario.password) return 'sem_senha';
    const limite = consumeForgotSend(usuario.email);
    if (!limite.ok) return 'limite';
    const enviado = await sendEmail({ to: usuario.email, ...resetPasswordMessage(emitirTokenNovaSenha(usuario)) });
    return enviado.ok ? 'enviado' : 'falhou';
  } catch (err) {
    console.warn('Esqueci a senha: erro ao procurar a conta:', (err && (err.code || err.name)) || 'x');
    return 'erro';
  }
}

let ultimoEnvio = Promise.resolve();

router.post('/forgot-password', (req, res) => {
  const limite = consumeForgot(clientIp(req));
  if (!limite.ok) return tooMany(res, limite.retryAfter);
  const digitado = typeof (req.body && req.body.email) === 'string' ? req.body.email.trim() : '';
  const email = digitado.toLowerCase();
  if (!emailValido(email)) return res.status(400).json({ error: INVALID_EMAIL, code: 'invalid_email' });
  // Sem a chave do Resend, ninguém recebe nada: dizer isso não revela contas.
  if (!emailConfigured()) return res.status(503).json({ error: UNAVAILABLE, code: 'email_unavailable' });
  res.json({ ok: true, message: FORGOT_OK });
  ultimoEnvio = new Promise((resolve) => setImmediate(() => enviarLinkSePuder(email, digitado).then(resolve, resolve)));
});

router.post('/reset-password', async (req, res) => {
  const limite = consumeReset(clientIp(req));
  if (!limite.ok) return tooMany(res, limite.retryAfter);
  const corpo = req.body || {};
  const senha = typeof corpo.password === 'string' ? corpo.password : '';
  if (senha.length < 6) return res.status(400).json({ error: PASSWORD_SHORT, code: 'password_short' });
  if (senha.length > 200) return res.status(400).json({ error: PASSWORD_LONG, code: 'password_long' });
  const dado = lerTokenNovaSenha(corpo.token);
  if (!dado) return res.status(400).json({ error: INVALID_LINK, code: 'invalid_token' });

  let usuario;
  try {
    usuario = (await db.query(BY_ID_SQL, [dado.userId])).rows[0];
  } catch (err) {
    return res.status(503).json({ error: RESET_UNAVAILABLE, code: 'reset_unavailable' });
  }
  // Conta apagada, e-mail trocado, senha já trocada (token usado) ou e-mail
  // não confirmado: a mesma resposta.
  if (!usuario || usuario.verified !== true || !tokenValePara(dado, usuario)) {
    return res.status(400).json({ error: INVALID_LINK, code: 'invalid_token' });
  }
  if (await bcrypt.compare(senha, usuario.password)) {
    return res.status(400).json({ error: SAME_PASSWORD, code: 'same_password' });
  }
  try {
    const hashNovo = await bcrypt.hash(senha, 10);
    const r = await gravarNovaSenha(db, { userId: usuario.id, hashNovo, hashAtual: usuario.password });
    // Outro uso ao mesmo tempo já trocou: este não grava.
    if (!r.rows.length) return res.status(400).json({ error: INVALID_LINK, code: 'invalid_token' });
  } catch (err) {
    return res.status(503).json({ error: RESET_UNAVAILABLE, code: 'reset_unavailable' });
  }
  clearAttempts('login:' + usuario.email);
  clearAttempts('login:' + normalizar(usuario.email));
  return res.json({ ok: true, message: RESET_OK });
});

module.exports = router;
module.exports._esperarEnvioParaTestes = () => ultimoEnvio;
