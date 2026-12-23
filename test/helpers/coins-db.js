// Ajuda dos testes: o ganho da moeda do dia (lib/coins.js, migração 030)
// roda dentro do registro, num SAVEPOINT. Fakes antigos de check-in podem
// responder estas consultas com «sem linhas» (= já tinha a moeda: 0).
const COIN_SQL = /^(SAVEPOINT moeda_do_dia|RELEASE SAVEPOINT moeda_do_dia|ROLLBACK TO SAVEPOINT moeda_do_dia|INSERT INTO coin_ledger)/;

function isCoinSql(sql) {
  return COIN_SQL.test(String(sql).replace(/\s+/g, ' ').trim());
}

module.exports = { isCoinSql, COIN_SQL };
