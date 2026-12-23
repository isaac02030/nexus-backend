// ============================================
// NEXUS — Token de «esqueci a senha» (senha por e-mail, PR 3)
//
// JWT com chave DERIVADA do JWT_SECRET e rótulo próprio: não serve como
// sessão, nem como chave de recuperação, nem para confirmar e-mail.
// Finalidade 'nova-senha', 30 minutos. Preso à pessoa, ao e-mail do
// momento e ao hash ATUAL da senha (só resumos sha256 viajam; nem o e-mail
// nem pedaço do hash). Uso único: depois da troca o hash muda e o token
// morre. Dois usos ao mesmo tempo: o UPDATE só grava se o hash ainda for
// o lido (lib/password-sessions.js, gravarNovaSenha).
// ============================================

const jwt = require('jsonwebtoken');
const { createHash } = require('crypto');
const { resumoEmail } = require('./email-token');

const FINALIDADE = 'nova-senha';
const VALIDADE_MIN = 30;

function chave() {
  const base = String(process.env.JWT_SECRET || '');
  return createHash('sha256').update(base + ':nexus-nova-senha-v1').digest('hex');
}

function resumoHash(hash) {
  return createHash('sha256').update(chave() + ':hash:' + String(hash || '')).digest('base64url').slice(0, 22);
}

function emitirTokenNovaSenha(usuario) {
  return jwt.sign(
    { userId: Number(usuario.id), em: resumoEmail(usuario.email), ph: resumoHash(usuario.password), tipo: FINALIDADE },
    chave(),
    { expiresIn: VALIDADE_MIN * 60, algorithm: 'HS256' }
  );
}

function lerTokenNovaSenha(token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > 1000) return null;
  let dado;
  try {
    dado = jwt.verify(token, chave(), { algorithms: ['HS256'] });
  } catch (err) {
    return null;
  }
  if (!dado || dado.tipo !== FINALIDADE) return null;
  const id = Number(dado.userId);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) return null;
  if (typeof dado.em !== 'string' || dado.em.length !== 22) return null;
  if (typeof dado.ph !== 'string' || dado.ph.length !== 22) return null;
  return { userId: id, em: dado.em, ph: dado.ph };
}

// O token ainda vale para esta linha da conta (mesmo e-mail, mesma senha)?
function tokenValePara(dado, usuario) {
  return Boolean(dado && usuario && usuario.password &&
    dado.em === resumoEmail(usuario.email) && dado.ph === resumoHash(usuario.password));
}

module.exports = { emitirTokenNovaSenha, lerTokenNovaSenha, tokenValePara, FINALIDADE, VALIDADE_MIN };
