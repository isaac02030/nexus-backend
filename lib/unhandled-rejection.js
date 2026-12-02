// ============================================
// NEXUS — Promessa rejeitada sem tratamento
//
// Sem este registro, o Node encerra o processo inteiro quando uma promessa
// é rejeitada sem catch (por exemplo, um erro dentro de um middleware
// assíncrono do Express 4): um pedido ruim derrubava o servidor de todos.
// Aqui só registramos o CÓDIGO ou o NOME do erro, nunca a mensagem: a
// mensagem pode trazer texto da pessoa (nota, post, pergunta).
// ============================================

// Só o código (ex.: '42P01') ou o nome (ex.: 'RangeError'); nunca o texto.
function safeReason(reason) {
  if (reason && typeof reason === 'object') {
    if (typeof reason.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(reason.code)) return reason.code;
    if (typeof reason.name === 'string' && /^[A-Za-z]{1,40}$/.test(reason.name)) return reason.name;
  }
  return 'erro';
}

function installUnhandledRejectionLog({ proc = process, log = console } = {}) {
  const handler = (reason) => {
    log.error('Promessa rejeitada sem tratamento:', safeReason(reason));
  };
  proc.on('unhandledRejection', handler);
  return handler;
}

module.exports = { safeReason, installUnhandledRejectionLog };
