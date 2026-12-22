// ============================================
// NEXUS — Senha e sessões (migração 028; senha por e-mail, PR 1 de 4)
//
// Trocar a senha grava users.password_changed_at. O login
// (middleware/auth.js) recusa sessão emitida antes dessa hora.
//
// O segundo do iat: o JWT só guarda o iat em segundos. Uma sessão do
// mesmo segundo da troca pode ser de antes ou de depois. Por isso:
// - toda sessão nova leva também iat_ms (a hora em milissegundos, do
//   relógio do servidor, o mesmo que grava a troca);
// - sessão sem iat_ms (emitida antes deste PR) no mesmo segundo da troca é
//   recusada: na dúvida, fecha.
// - a hora da troca vem do relógio do servidor (Date), não do NOW() do
//   banco, para os dois lados usarem o mesmo relógio.
//
// Coluna ausente (028 não aplicada): a consulta usa to_jsonb, então não
// quebra; volta vazio e tudo funciona como antes. Outro erro de banco quem
// trata é quem chama (o auth fecha com 503).
// ============================================

const jwt = require('jsonwebtoken');

const SESSION_TTL = '30d';

// Uma só consulta por pedido, como antes: a conta existe e, se a 028 já
// estiver aplicada, quando a senha foi trocada (em ms; vazio = nunca).
const AUTH_USER_SQL =
  `SELECT 1 AS ok,
          floor(extract(epoch FROM (to_jsonb(users) ->> 'password_changed_at')::timestamptz) * 1000)::bigint
            AS password_changed_ms
   FROM users WHERE id = $1`;

function assinarSessao(user, agoraMs = Date.now()) {
  return jwt.sign(
    { userId: user.id, username: user.username, iat_ms: agoraMs, iat: Math.floor(agoraMs / 1000) },
    process.env.JWT_SECRET,
    { expiresIn: SESSION_TTL }
  );
}

// iat_ms só vale se for coerente com o iat (mesmo segundo). Fora disso,
// fica só o iat, que é o caso mais restritivo.
function horaDaSessaoMs(decoded) {
  const iat = Number(decoded && decoded.iat);
  if (!Number.isInteger(iat) || iat <= 0) return null;
  const ms = Number(decoded.iat_ms);
  if (Number.isInteger(ms) && Math.floor(ms / 1000) === iat) return { ms, exato: true };
  return { ms: iat * 1000, exato: false };
}

// true = a sessão foi emitida antes da última troca de senha (ou não dá
// para saber): recusar.
function sessaoAnteriorATroca(decoded, passwordChangedMs) {
  if (passwordChangedMs === null || passwordChangedMs === undefined || passwordChangedMs === '') return false;
  const troca = Number(passwordChangedMs);
  if (!Number.isFinite(troca)) return true;
  const hora = horaDaSessaoMs(decoded);
  if (!hora) return true;
  if (hora.exato) return hora.ms < troca;
  // Sem ms: o token saiu em algum ponto de [iat, iat + 999 ms].
  // Só passa se o segundo inteiro for depois da troca.
  return hora.ms <= troca;
}

// Grava a nova senha e a hora da troca numa só instrução. Sem a coluna
// (42703, 028 não aplicada), grava só a senha, como antes.
// `extraWhere` mantém a trava otimista de quem chama (ex.: o hash antigo).
async function gravarNovaSenha(db, { userId, hashNovo, hashAtual, agoraMs = Date.now() }) {
  const params = [hashNovo, userId, hashAtual];
  try {
    return await db.query(
      `UPDATE users SET password = $1, password_changed_at = $4, updated_at = NOW()
       WHERE id = $2 AND password = $3 RETURNING id`,
      params.concat([new Date(agoraMs)])
    );
  } catch (err) {
    if (!err || err.code !== '42703') throw err;
    return db.query(
      'UPDATE users SET password = $1, updated_at = NOW() WHERE id = $2 AND password = $3 RETURNING id',
      params
    );
  }
}

module.exports = {
  AUTH_USER_SQL,
  SESSION_TTL,
  assinarSessao,
  horaDaSessaoMs,
  sessaoAnteriorATroca,
  gravarNovaSenha
};
