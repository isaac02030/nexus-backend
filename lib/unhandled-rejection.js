// ============================================
// NEXUS — Promessa rejeitada sem tratamento
//
// Uma promessa rejeitada sem catch (por exemplo, um erro dentro de um
// middleware assíncrono do Express 4) deixa o servidor num estado incerto.
// Aqui: registra só o CÓDIGO ou o NOME do erro (nunca a mensagem, que pode
// trazer texto da pessoa) e encerra de forma ordenada, com o desligamento
// limpo de lib/shutdown.js (para de aceitar pedidos, para os lembretes,
// fecha o banco, com limite de tempo) e saída 1, para o provedor reiniciar.
// ============================================

// Só o código (ex.: '42P01') ou o nome (ex.: 'RangeError'); nunca o texto.
function safeReason(reason) {
  if (reason && typeof reason === 'object') {
    if (typeof reason.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(reason.code)) return reason.code;
    if (typeof reason.name === 'string' && /^[A-Za-z]{1,40}$/.test(reason.name)) return reason.name;
  }
  return 'erro';
}

// shutdown: a função de lib/shutdown.js (createShutdown). Sem ela, sai
// direto com 1 (exit injetável nos testes).
function installUnhandledRejectionHandler({
  proc = process,
  log = console,
  shutdown = null,
  exit = code => process.exit(code)
} = {}) {
  const handler = (reason) => {
    log.error('Promessa rejeitada sem tratamento:', safeReason(reason), '- encerrando para reiniciar.');
    if (typeof shutdown === 'function') shutdown('unhandledRejection', 1);
    else exit(1);
  };
  proc.on('unhandledRejection', handler);
  return handler;
}

module.exports = { safeReason, installUnhandledRejectionHandler };
