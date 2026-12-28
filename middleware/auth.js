// ============================================
// NEXUS — Middleware de Autenticação
// Verifica se o utilizador tem um token válido
// antes de aceder a rotas protegidas
//
// Além do token, confere a cada pedido que a conta ainda existe
// (SELECT 1 por id, chave primária). Conta excluída = 401, mesmo depois
// de reiniciar o servidor. Banco fora = 503: falha fechado, nunca deixa
// passar sem conferir.
//
// Senha trocada (migração 028): sessão com versão de senha antiga = 401
// session_ended. Sem a 028 a consulta volta vazio nesse campo e tudo segue
// como antes (lib/password-sessions.js explica a versão e o iat).
// ============================================

const jwt = require('jsonwebtoken');
const { db } = require('../lib/db');
const { AUTH_USER_SQL, sessaoAnteriorATroca, normalizarVersao } = require('../lib/password-sessions');

const SESSION_ENDED_MESSAGE = 'Sessão encerrada. Entre de novo.';
const AUTH_UNAVAILABLE_MESSAGE = 'Não foi possível conferir sua sessão agora. Tente de novo em instantes.';

function validUserId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

async function auth(req, res, next) {
  // O token vem no header: Authorization: Bearer <token>
  const header = req.headers['authorization'];
  const token  = header && header.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Acesso negado. Token não fornecido.' });
  }

  // Token vencido, com outro segredo ou estragado: a sessão acabou. 401 com
  // code 'session_ended', que o site trata levando ao login (auditoria do
  // Argos, 30/11, item 1). Antes era 403 e a pessoa ficava presa no erro.
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ error: SESSION_ENDED_MESSAGE, code: 'session_ended' });
  }

  const userId = validUserId(decoded && decoded.userId);
  if (!userId) {
    return res.status(401).json({ error: SESSION_ENDED_MESSAGE, code: 'session_ended' });
  }

  let row;
  try {
    const result = await db.query(AUTH_USER_SQL, [userId]);
    row = result.rows[0] || null;
  } catch (err) {
    // Só o código do erro: nada do pedido.
    console.error('Auth check error:', (err && (err.code || err.name)) || 'unknown');
    return res.status(503).json({ error: AUTH_UNAVAILABLE_MESSAGE, code: 'auth_unavailable' });
  }

  if (!row) {
    return res.status(401).json({ error: SESSION_ENDED_MESSAGE, code: 'session_ended' });
  }

  if (sessaoAnteriorATroca(decoded, row.password_changed_ms)) {
    return res.status(401).json({ error: SESSION_ENDED_MESSAGE, code: 'session_ended' });
  }

  req.user = decoded; // Guardamos os dados do utilizador na req
  // A versão da senha que este pedido conferiu. Rota que assina sessão nova
  // ou lê o hash usa ESTA, nunca uma lida depois (troca no meio do pedido).
  req.passwordVersion = normalizarVersao(row.password_changed_ms);
  // Conta suspensa entra e usa o próprio app; quem nega é lib/suspension.js.
  req.suspended = row.suspended === true;
  next();             // Continua para a rota seguinte
}

module.exports = auth;
module.exports.SESSION_ENDED_MESSAGE = SESSION_ENDED_MESSAGE;
module.exports.AUTH_UNAVAILABLE_MESSAGE = AUTH_UNAVAILABLE_MESSAGE;
