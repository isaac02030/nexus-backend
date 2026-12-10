// ============================================
// NEXUS — Aviso de mensagem ligado de fábrica nas duplas novas
//
// Decisão do dono do projeto de 07/12 (substitui o «desligado por padrão» de
// 23/11): quando alguém entra num Duo ou Rival novo, o aviso de mensagem nova
// do chat (migração 010, users.message_notice_opt_in) passa a vir LIGADO.
// Quem desligou de propósito não é religado.
//
// Como saber quem desligou de propósito, sem migração nova:
// - NULL  = a pessoa nunca mexeu no interruptor (a 010 não tem DEFAULT);
// - FALSE = só nasce do PUT /api/users/me/notification-preferences, ou seja,
//           da própria pessoa tocando no interruptor;
// - TRUE  = ligou (ela mesma ou este padrão).
// Então só a linha com NULL muda. A versão gravada é outra
// (MESSAGE_NOTICE_DEFAULT_VERSION), para o banco mostrar que veio do padrão
// e não de um toque da pessoa. A hora é a do banco (NOW()), e a regra da 010
// (escolha sem data não existe) continua valendo.
//
// Roda DEPOIS do COMMIT do par: antes da migração 010 a coluna não existe e o
// erro 42703 dentro da transação derrubaria o aceite. Aqui qualquer falha é
// engolida: o par já está formado e o aviso é só um extra.
// O aviso continua com as regras de sempre: no máximo 1 por dia por conversa,
// sem nome nem trecho, e a crise nunca gera aviso (routes/messages.js).
// ============================================

const MESSAGE_NOTICE_DEFAULT_VERSION = 'aviso-par-padrao-1';

const MESSAGE_NOTICE_DEFAULT_SQL = `UPDATE users
   SET message_notice_opt_in = TRUE,
       message_notice_opt_in_at = NOW(),
       message_notice_opt_in_version = $3
   WHERE id IN ($1, $2)
     AND message_notice_opt_in IS NULL`;

// queryable: o client da transação (já com COMMIT) ou o pool.
// Devolve quantas pessoas tiveram o aviso ligado agora (0 se falhou).
async function turnOnMessageNoticeForPair(queryable, userIdA, userIdB) {
  if (!queryable || userIdA == null || userIdB == null) return 0;
  try {
    const result = await queryable.query(MESSAGE_NOTICE_DEFAULT_SQL, [
      userIdA,
      userIdB,
      MESSAGE_NOTICE_DEFAULT_VERSION
    ]);
    return (result && result.rowCount) || 0;
  } catch (err) {
    // Antes da 010 (42703) ou banco fora: o par segue sem o aviso ligado.
    return 0;
  }
}

module.exports = {
  MESSAGE_NOTICE_DEFAULT_SQL,
  MESSAGE_NOTICE_DEFAULT_VERSION,
  turnOnMessageNoticeForPair
};
