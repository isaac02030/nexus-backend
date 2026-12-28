// ============================================
// NEXUS — Conta suspensa (migração 034; plano de moderação, parte 4)
//
// A pessoa suspensa não faz nada que OUTRAS pessoas vejam. Continua com:
// login, registro do dia, ajuda de crise, bloquear, denunciar, sair de par ou
// comunidade, avisos e excluir a conta.
//
// denySuspended é a ÚNICA função que nega. Toda rota de escrita está numa das
// listas de test/suspension-routes.test.js: rota nova fora delas falha o teste.
//
// Ordem numa rota com texto: filtro de crise PRIMEIRO, suspensão depois. Quem
// está suspenso e escreve um sinal de crise vê a ajuda, não o 403.
//
// Rota cujo texto ninguém filtra para o resto das pessoas (nome no perfil,
// contato da Porta Aberta): passa o texto em options.texts e a ajuda vem daqui.
//
// Sem a 034: to_jsonb devolve vazio, ninguém está suspenso, nada quebra.
// ============================================

const crypto = require('crypto');
const { db } = require('./db');
const { classifyNote } = require('./crisis-filter');
const { tooLongToFilter } = require('./note-limit');
const { pausarAvisosPorCrise } = require('./reminder-pause');

const SUSPENDED_CODE = 'account_suspended';
// O e-mail de contato que o site já mostra.
const CONTACT_EMAIL = 'nexusatendimento10@gmail.com';

const suspendedSql = (alias) => `((to_jsonb(${alias}) ->> 'suspended_at') IS NOT NULL)`;
const SUSPENDED_USER_SQL = `SELECT ${suspendedSql('users')} AS suspended FROM users WHERE id = $1`;

// Código da suspensão: a equipe e a própria pessoa veem o mesmo, e ele não diz
// quem é. Sai do id com o segredo do servidor; nada a mais no banco. Trocar o
// JWT_SECRET muda os códigos (a lista mostra os novos).
function suspensionReference(userId) {
  const hex = crypto.createHmac('sha256', String(process.env.JWT_SECRET))
    .update(`suspension:${Number(userId)}`).digest('hex').slice(0, 12).toUpperCase();
  return hex.match(/.{4}/g).join('-');
}

// PROPOSTA de texto, para o sim do dono do projeto.
function suspendedBody(userId) {
  const reference = suspensionReference(userId);
  const text = 'Sua conta está suspensa. Por enquanto, você não pode publicar, conversar nem participar com outras pessoas. '
    + 'Seu registro do dia e os contatos de ajuda continuam aqui. '
    + `Se acha que foi um engano, escreva para ${CONTACT_EMAIL} com o código ${reference}.`;
  return { error: text, message: text, code: SUSPENDED_CODE, reference, contact: CONTACT_EMAIL };
}

// A mesma frase da porta 18+ (lib/adult-gate.js), já aprovada.
const CRISIS_MESSAGE = 'Nada foi enviado. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';

// true = já respondeu (403, ou a ajuda se options.texts tem um sinal de crise)
// e a rota para. Nada é gravado, a não ser a pausa dos avisos na crise.
// Sem executor: vale o que o login leu neste pedido (req.suspended).
// Com executor: lê de novo. Numa transação com a linha da pessoa travada
// (FOR UPDATE), a suspensão ou veio antes (nega) ou espera esta gravação.
// Conexão de transação: desfaz antes de responder. Erro de banco sobe: não grava.
async function denySuspended(req, res, executor = null, { texts = [] } = {}) {
  let suspended = req.suspended === true;
  if (!suspended && executor) {
    const result = await executor.query(SUSPENDED_USER_SQL, [req.user.userId]);
    suspended = result.rows[0]?.suspended === true;
  }
  if (!suspended) return false;
  if (executor && typeof executor.release === 'function') await executor.query('ROLLBACK');
  for (const text of texts) {
    const level = typeof text === 'string' && !tooLongToFilter(text) ? classifyNote(text) : null;
    if (level) {
      await pausarAvisosPorCrise(executor || db, req.user.userId);
      res.status(200).json({ saved: false, crisis: true, crisis_level: level, message: CRISIS_MESSAGE });
      return true;
    }
  }
  res.status(403).json(suspendedBody(req.user.userId));
  return true;
}

module.exports = {
  SUSPENDED_CODE, CONTACT_EMAIL, SUSPENDED_USER_SQL,
  suspendedSql, suspensionReference, suspendedBody, denySuspended
};
