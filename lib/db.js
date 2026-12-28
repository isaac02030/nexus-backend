// ============================================
// NEXUS — Conexão única com o Postgres
//
// Um Pool só para o servidor inteiro. Todas as rotas usam este `db`.
// Antes cada rota abria o seu (cerca de 11 Pools de até 10 conexões cada),
// o que podia passar do limite de conexões de um plano pequeno.
//
// Tamanho: DATABASE_POOL_MAX (padrão 5). TLS e regras: lib/db-config.js.
// ============================================

const { Pool } = require('pg');
const { buildPoolConfig } = require('./db-config');
const { safeReason } = require('./unhandled-rejection');

// Os avisos (ex.: TLS em modo require) saem uma vez, na subida (server.js).
const { config } = buildPoolConfig(process.env);

const db = new Pool(config);

// Uma conexão parada que cai (banco reiniciou, rede) emite 'error' no Pool.
// Sem este ouvinte o processo inteiro cairia. Loga só o código, sem dados.
db.on('error', err => {
  console.error('Uma conexão parada com o banco caiu; o Pool abre outra quando precisar.', err && err.code ? `(código ${err.code})` : '');
});

// Enquanto uma rota usa a conexão (no meio de uma transação), o Pool tira o
// ouvinte dele: se ela caísse aí, o processo inteiro cairia. Este fica só
// durante o uso. A consulta da rota falha, a rota responde o erro dela e, no
// release(), o Pool descarta a conexão quebrada. Loga só o código, sem dados.
const inUse = new WeakMap();

db.on('acquire', client => {
  let logged = false; // o pg pode emitir dois erros na mesma queda
  const onError = err => {
    if (logged) return;
    logged = true;
    console.error('Uma conexão em uso com o banco caiu; o pedido falha e o Pool abre outra.', `(${safeReason(err)})`);
  };
  inUse.set(client, onError);
  client.on('error', onError);
});

db.on('release', (_err, client) => {
  const onError = inUse.get(client);
  if (onError) client.removeListener('error', onError);
  inUse.delete(client);
});

let closing = null;

// Fecha o Pool uma vez só (chamar de novo devolve a mesma promessa).
function closeDb() {
  if (!closing) closing = db.end();
  return closing;
}

module.exports = { db, closeDb };
