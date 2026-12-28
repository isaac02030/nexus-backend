// Confere se um e-mail tem prova do aceite dos Termos (migração 037). Só lê.
//
//   npm run proof:check        depois digite o e-mail e Enter
//
// O e-mail entra por digitação (entrada padrão), nunca no comando: assim não
// fica no histórico do terminal. O script não mostra o e-mail de volta.
// Precisa de DATABASE_URL (usuário das migrações: o do app não lê o código) e
// de ACCEPTANCE_PROOF_KEY. Prova feita com uma chave antiga: rode de novo com ela.
const readline = require('readline');
const { databaseUrl } = require('./pg-env');
const { proofKey, normalizeEmail, emailCode, keyFingerprint } = require('../lib/acceptance-proof');

function stop(message) {
  console.error(message);
  process.exit(1);
}

async function readEmail() {
  if (process.stdin.isTTY) process.stderr.write('E-mail da conta excluída: ');
  for await (const line of readline.createInterface({ input: process.stdin })) return normalizeEmail(line);
  return '';
}

async function main() {
  if (process.argv.length > 2) stop('Não escreva o e-mail no comando. Rode sem nada depois e digite quando ele pedir.');
  const key = proofKey();
  if (!key) stop('Falta ACCEPTANCE_PROOF_KEY, ou ela é curta demais ou igual a outro segredo. Use a chave guardada no gerenciador de senhas.');
  const url = databaseUrl();
  const email = await readEmail();
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) stop('Isso não parece um e-mail. Rode de novo.');

  const { Client } = require('pg');
  const { buildPoolConfig } = require('../lib/db-config');
  const { connectionString, ssl } = buildPoolConfig({ ...process.env, DATABASE_URL: url }).config;
  const client = new Client({ connectionString, ssl });
  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');
    const { rows } = await client.query(
      `SELECT terms_version, terms_accepted_at, age_statement, apagar_em FROM acceptance_proofs
       WHERE email_code = $1 ORDER BY terms_accepted_at`, [emailCode(key, email)]);
    const others = (await client.query(
      'SELECT COUNT(*)::int AS n FROM acceptance_proofs WHERE key_fingerprint <> $1', [keyFingerprint(key)])).rows[0].n;
    await client.query('ROLLBACK');
    for (const row of rows) {
      console.log(`Termos ${row.terms_version}, aceitos em ${row.terms_accepted_at.toISOString()} (UTC). `
        + `Idade: ${row.age_statement || 'sem registro'}. Guardado até ${row.apagar_em.toISOString().slice(0, 10)}.`);
    }
    if (!rows.length) console.log('Nenhuma prova para este e-mail com esta chave.');
    if (!rows.length && others) console.log(`Há ${others} prova(s) feita(s) com outra chave. Se tiver a chave antiga, rode de novo com ela.`);
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => stop({
  '42501': 'Este usuário do banco não pode ler as provas. Use o usuário das migrações.',
  '42P01': 'A tabela das provas ainda não existe: falta aplicar a migração 037.'
}[err && err.code] || `Não deu para conferir (${(err && (err.code || err.name)) || 'erro'}).`));
