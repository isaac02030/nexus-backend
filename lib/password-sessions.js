// ============================================
// NEXUS — Senha e sessões (migração 028; senha por e-mail, PR 1 de 4)
//
// Trocar a senha grava users.password_changed_at. A sessão leva a
// «versão da senha» (pv) que a autorizou: o password_changed_at em ms
// lido na MESMA consulta do hash no login (0 = nunca trocada). O login
// (middleware/auth.js) exige que a versão do token seja a do banco.
// Assim uma troca que acontece no meio de um login, de um PUT /profile ou
// de um /recovery-key não deixa sessão nova viva (achado do Argos no #92):
// quem assinou com a versão antiga é recusado no próximo pedido.
// A versão é só uma hora (a da última troca), nada da senha nem do hash.
//
// Sessão sem pv (emitida antes deste PR): vale enquanto a senha não for
// trocada; depois de uma troca, só se o segundo inteiro do iat for depois
// dela (na dúvida, fecha). Publicar não desloga ninguém.
//
// Coluna ausente (028 não aplicada) ou nunca trocada: a consulta usa
// to_jsonb, volta vazio e tudo funciona como antes (qualquer sessão válida
// passa). Outro erro de banco quem trata é quem chama (o auth fecha com 503).
// ============================================

const jwt = require('jsonwebtoken');
const { suspendedSql } = require('./suspension');

const SESSION_TTL = '30d';

// Uma só consulta por pedido, como antes: a conta existe e, se a 028 já
// estiver aplicada, quando a senha foi trocada (em ms; vazio = nunca). Com a
// 034, também se está suspensa (sem ela, false).
// A versão da senha (ms da última troca) numa expressão só, para o login e
// o /recovery-key a lerem na MESMA consulta do hash.
const PASSWORD_VERSION_SQL =
  "floor(extract(epoch FROM (to_jsonb(users) ->> 'password_changed_at')::timestamptz) * 1000)::bigint";

const AUTH_USER_SQL =
  `SELECT 1 AS ok,
          ${PASSWORD_VERSION_SQL}
            AS password_changed_ms,
          ${suspendedSql('users')} AS suspended
   FROM users WHERE id = $1`;

// versaoSenha: a versão lida junto com o hash (login) ou a que o auth
// conferiu neste pedido (req.passwordVersion). 0 = nunca trocada.
function assinarSessao(user, versaoSenha = 0) {
  const pv = normalizarVersao(versaoSenha);
  return jwt.sign(
    { userId: user.id, username: user.username, pv },
    process.env.JWT_SECRET,
    { expiresIn: SESSION_TTL }
  );
}

// ms inteiro >= 0; vazio, texto estranho ou negativo = 0.
function normalizarVersao(valor) {
  if (valor === null || valor === undefined || valor === '') return 0;
  const n = Number(valor);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

// true = recusar. passwordChangedMs é o do banco (vazio = nunca trocada
// ou 028 ausente: nada muda).
function sessaoAnteriorATroca(decoded, passwordChangedMs) {
  if (passwordChangedMs === null || passwordChangedMs === undefined || passwordChangedMs === '') return false;
  const troca = Number(passwordChangedMs);
  if (!Number.isSafeInteger(troca) || troca < 0) return true;
  if (decoded && Object.prototype.hasOwnProperty.call(decoded, 'pv')) {
    // Sessão com versão: só a versão atual vale.
    return !(Number.isSafeInteger(decoded.pv) && decoded.pv === troca);
  }
  // Sessão antiga, sem versão: o iat só tem segundos. Só passa se o
  // segundo inteiro for depois da troca.
  const iat = Number(decoded && decoded.iat);
  if (!Number.isInteger(iat) || iat <= 0) return true;
  return iat * 1000 <= troca;
}

// Grava a nova senha e a hora da troca numa só instrução. Sem a coluna
// (42703, 028 não aplicada), grava só a senha, como antes.
// `extraWhere` mantém a trava otimista de quem chama (ex.: o hash antigo).
// Trocar a senha também apaga as inscrições de push da pessoa (aparelhos
// com a sessão encerrada não podem mais cancelar a inscrição). Numa
// transação: primeiro o UPDATE (trava a linha da pessoa), depois o DELETE,
// que é outra instrução e por isso vê também a inscrição que um /subscribe
// tenha gravado enquanto o UPDATE esperava a trava. O /subscribe confere a
// versão da senha com a linha da pessoa travada (routes/notifications.js).
// Senha e inscrições mudam juntas ou nada muda. [Para o sim do dono.]
const TROCA_SQL =
  `UPDATE users SET password = $1, password_changed_at = $4, updated_at = NOW()
   WHERE id = $2 AND password = $3 RETURNING id`;
const TROCA_SEM_028_SQL =
  'UPDATE users SET password = $1, updated_at = NOW() WHERE id = $2 AND password = $3 RETURNING id';
const APAGAR_PUSH_SQL = 'DELETE FROM push_subscriptions WHERE user_id = $1';

async function gravarNovaSenha(db, { userId, hashNovo, hashAtual, agoraMs = Date.now() }) {
  const params = [hashNovo, userId, hashAtual];
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    let r;
    try {
      r = await client.query(TROCA_SQL, params.concat([new Date(agoraMs)]));
    } catch (err) {
      if (!err || err.code !== '42703') throw err;
      // Sem a 028: recomeça a transação e grava só a senha, como antes.
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      r = await client.query(TROCA_SEM_028_SQL, params);
    }
    if (r.rows.length) await client.query(APAGAR_PUSH_SQL, [userId]);
    await client.query('COMMIT');
    return r;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* já desfeita */ }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  AUTH_USER_SQL,
  PASSWORD_VERSION_SQL,
  SESSION_TTL,
  assinarSessao,
  normalizarVersao,
  sessaoAnteriorATroca,
  gravarNovaSenha
};
