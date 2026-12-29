// ============================================
// NEXUS — Prova do aceite depois da exclusão da conta (migração 037)
//
// Ao excluir a conta, na mesma transação, fica por 5 anos: um código no lugar
// do e-mail, a versão dos Termos aceita, quando, e «18+ autodeclarado». Sem
// e-mail, número da conta, IP, aparelho nem data de nascimento.
//
// O código é o HMAC-SHA256 do e-mail (sem espaços em volta, em minúsculas) com
// ACCEPTANCE_PROOF_KEY. Sem a chave, nem o código nem a lista de e-mails
// prováveis servem para nada; por isso ela não fica no banco nem no backup.
// Trocar a chave: guardar a antiga, ou as provas antigas não se conferem.
//
// Só guarda o que existe: conta sem aceite registrado não ganha prova.
// Nada aqui impede a exclusão: sem chave, sem a 037 ou com erro, a conta sai
// do mesmo jeito e o log leva só o código do erro.
// ============================================
const crypto = require('crypto');
const { acceptanceProofKeyProblem } = require('./startup-config');

const AGE_STATEMENT = '18+ autodeclarado';

// A chave, ou null se faltar, for fraca (daria para testar e-mails por força) ou
// for igual a outro segredo (trocar o outro perderia as provas).
function proofKey(env = process.env) {
  return acceptanceProofKeyProblem(env) ? null : String(env.ACCEPTANCE_PROOF_KEY).trim();
}

const normalizeEmail = (email) => String(email || '').trim().toLowerCase();
const emailCode = (key, email) => crypto.createHmac('sha256', key).update(normalizeEmail(email)).digest('hex');
const keyFingerprint = (key) => crypto.createHash('sha256').update(`nexus:prova-do-aceite:${key}`).digest('hex').slice(0, 12);

const ACCOUNT_SQL = `
  SELECT email, to_jsonb(users) ->> 'terms_version' AS terms_version,
         to_jsonb(users) ->> 'terms_accepted_at' AS terms_accepted_at,
         (to_jsonb(users) ->> 'adult_confirmed_at') IS NOT NULL AS adult
  FROM users WHERE id = $1`;

// Dentro da transação da exclusão, depois da senha conferida e antes de apagar.
async function saveAcceptanceProof(client, userId) {
  await client.query('SAVEPOINT prova_do_aceite');
  try {
    const account = (await client.query(ACCOUNT_SQL, [userId])).rows[0];
    if (account?.terms_version && account.terms_accepted_at) {
      const key = proofKey();
      if (!key) throw Object.assign(new Error('sem chave'), { code: 'proof_key_missing' });
      await client.query(
        `INSERT INTO acceptance_proofs (email_code, key_fingerprint, terms_version, terms_accepted_at, age_statement)
         VALUES ($1, $2, $3, $4, $5)`,
        [emailCode(key, account.email), keyFingerprint(key), account.terms_version, account.terms_accepted_at,
          account.adult ? AGE_STATEMENT : null]
      );
    }
    await client.query('RELEASE SAVEPOINT prova_do_aceite');
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT prova_do_aceite');
    console.error('Acceptance proof error:', (err && (err.code || err.name)) || 'unknown');
  }
}

module.exports = { proofKey, normalizeEmail, emailCode, keyFingerprint, saveAcceptanceProof };
