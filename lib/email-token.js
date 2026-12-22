// ============================================
// NEXUS — Token de confirmação de e-mail (senha por e-mail, PR 2)
//
// JWT com chave DERIVADA do JWT_SECRET e rótulo próprio (como em
// lib/recovery-key.js): não serve como sessão nem como chave de
// recuperação, e não exige variável nova. Finalidade 'confirmar-email',
// 30 minutos, preso à pessoa (id) E ao e-mail do momento (só um resumo
// sha256 do e-mail viaja, nunca o e-mail). Se o e-mail da conta mudar,
// o token não vale.
// ============================================

const jwt = require('jsonwebtoken');
const { createHash } = require('crypto');

const FINALIDADE = 'confirmar-email';
const VALIDADE_MIN = 30;

function chave() {
  const base = String(process.env.JWT_SECRET || '');
  return createHash('sha256').update(base + ':nexus-confirmar-email-v1').digest('hex');
}

function resumoEmail(email) {
  const normal = String(email || '').trim().toLowerCase();
  return createHash('sha256').update('nexus-email:' + normal).digest('base64url').slice(0, 22);
}

function emitirToken(usuario) {
  return jwt.sign(
    { userId: Number(usuario.id), em: resumoEmail(usuario.email), tipo: FINALIDADE },
    chave(),
    { expiresIn: VALIDADE_MIN * 60, algorithm: 'HS256' }
  );
}

// Devolve { userId, em } ou null (vencido, adulterado, de outra finalidade).
function lerToken(token) {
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
  return { userId: id, em: dado.em };
}

function mesmoEmail(dado, emailAtual) {
  return Boolean(dado && emailAtual && dado.em === resumoEmail(emailAtual));
}

module.exports = { emitirToken, lerToken, mesmoEmail, resumoEmail, FINALIDADE, VALIDADE_MIN };
