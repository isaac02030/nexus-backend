// ============================================
// NEXUS — Aviso à equipe: entrou denúncia na fila (post, comentário ou chat)
//
// Um e-mail de texto fixo, sem nada da denúncia: nem texto, nome, número,
// motivo ou de onde veio. Endereço em MODERATION_ALERT_EMAIL (só no provedor
// do servidor). Sem ela, ou sem RESEND_API_KEY, não envia e nada quebra.
//
// No máximo 1 por hora, e «perigoso» tem a sua própria vez: uma denúncia comum
// não cala uma perigosa (até 2 por hora, um de cada). Os dois e-mails são iguais
// e não dizem qual é. A hora fica na memória: ao reiniciar o servidor a
// contagem recomeça (pode sair um a mais) e, com mais de um servidor, vale para
// cada um. Denúncia que entra dentro da hora não gera e-mail depois: a equipe
// abre a fila todo dia mesmo sem aviso.
// Se o Resend recusou (http_...), nada saiu e a próxima denúncia tenta de novo.
// Se a resposta não chegou (timeout, network), o e-mail pode ter saído: conta.
// Entra na conta do dia (lib/email-limits.js); com os 100 do Resend gastos, não sai.
// ============================================
const { sendEmail } = require('./email');
const { consumeTeamNotice, giveBackTeamNotice } = require('./email-limits');
const { URGENT_REASON } = require('./post-reports');

const NOTICE_EVERY_MS = 60 * 60 * 1000;
const NOTICE_SUBJECT = 'Nexus: há denúncia na fila';
const NOTICE_TEXT = 'Abra a área da equipe.';

const lastSentAt = { common: null, urgent: null };

// Devolve o motivo ('sent', 'off', 'recent', 'limit' ou o do sendEmail). Nunca lança.
async function sendReportNotice(reason, { env = process.env, now = Date.now, send = sendEmail } = {}) {
  const to = typeof env.MODERATION_ALERT_EMAIL === 'string' ? env.MODERATION_ALERT_EMAIL.trim() : '';
  if (!to) return 'off';
  const slot = reason === URGENT_REASON ? 'urgent' : 'common';
  const at = now();
  if (lastSentAt[slot] !== null && at - lastSentAt[slot] < NOTICE_EVERY_MS) return 'recent';
  if (!consumeTeamNotice(at).ok) return 'limit';
  // Marca antes de enviar: duas denúncias juntas não mandam dois.
  lastSentAt[slot] = at;
  try {
    const result = await send({ to, subject: NOTICE_SUBJECT, html: `<p>${NOTICE_TEXT}</p>`, text: NOTICE_TEXT }, { env });
    if (result.ok) return 'sent';
    // O sendEmail já registrou o código da falha.
    if (/^(http_|not_configured)/.test(result.reason)) {
      lastSentAt[slot] = null;
      giveBackTeamNotice(at);
    }
    return result.reason;
  } catch (_) {
    console.warn('Aviso de denúncia não enviado: error');
    return 'error';
  }
}

// Para as rotas: chamar logo depois do COMMIT. Só roda depois que a resposta
// foi entregue, e ninguém espera por ele.
function noticeReportAfterResponse(reason) {
  setImmediate(sendReportNotice, reason);
}

function resetReportNotice() {
  lastSentAt.common = null;
  lastSentAt.urgent = null;
}

module.exports = { sendReportNotice, noticeReportAfterResponse, resetReportNotice, NOTICE_EVERY_MS, NOTICE_SUBJECT, NOTICE_TEXT };
