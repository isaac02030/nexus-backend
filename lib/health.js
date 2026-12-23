// ============================================
// NEXUS — /health: o servidor e o banco respondem?
//
// Para o aviso de queda (um vigia de fora pergunta de tempos em tempos).
// 200 {"ok":true} ou 503 {"ok":false}, e mais nada: sem versão, sem nome de
// host, sem texto de erro. Aberto, sem login.
//
// Contra abuso: o resultado vale por alguns segundos e os pedidos ao mesmo
// tempo dividem a mesma consulta. No pior caso é um SELECT 1 por vez, usando
// uma só conexão do Pool, por mais pedidos que cheguem.
// ============================================

const TIMEOUT_MS = 2000;
const KEEP_MS = 5000;

// query({ text, query_timeout }) → promessa. Devolve check() → true ou false;
// check() nunca rejeita.
function createHealthCheck({ query, timeoutMs = TIMEOUT_MS, keepMs = KEEP_MS, now = () => performance.now() }) {
  let last = null;      // { ok, at }: o último resultado
  let current = null;   // a conferência que os pedidos de agora dividem
  let busy = false;     // a consulta passou do tempo e ainda não terminou

  async function ask() {
    // Banco travado: não empilha outra consulta enquanto a anterior não acaba.
    if (busy) return false;
    busy = true;
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, false); });
    // query_timeout: o pg desiste da consulta e devolve a conexão. O timer
    // cobre também a espera por uma conexão livre no Pool.
    const answer = Promise.resolve()
      .then(() => query({ text: 'SELECT 1', query_timeout: timeoutMs }))
      .then(() => true, () => false)
      .finally(() => { busy = false; });
    const ok = await Promise.race([answer, late]);
    clearTimeout(timer);
    return ok;
  }

  return function check() {
    if (current) return current;
    if (last && now() - last.at < keepMs) return Promise.resolve(last.ok);
    current = ask().then((ok) => {
      last = { ok, at: now() };
      current = null;
      return ok;
    });
    return current;
  };
}

// O Express atende HEAD com a mesma rota do GET. res.end, e não res.json:
// sem ETag, um pedido repetido nunca vira 304.
function healthHandler(check) {
  return async function health(req, res) {
    const ok = await check();
    res.removeHeader('X-Powered-By');
    res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' });
    res.status(ok ? 200 : 503).end(JSON.stringify({ ok }));
  };
}

module.exports = { createHealthCheck, healthHandler, TIMEOUT_MS, KEEP_MS };
