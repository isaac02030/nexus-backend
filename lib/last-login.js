// Hora do último login (users.last_login_at, migração 022).
//
// Só grava a hora. Não toca em senha, hash, token nem em updated_at (updated_at
// aparece nos dados públicos da pessoa; esta hora não).
// Chamada depois que o login ou o cadastro deram certo. Se a coluna ainda não
// existe (migração 022 não aplicada) ou o banco falha, o erro NÃO atrapalha a
// pessoa: entra do mesmo jeito, e o log guarda só o código do erro.

async function recordLogin(db, userId) {
  try {
    await db.query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [userId]);
    return true;
  } catch (err) {
    console.error('Hora do login não gravada:', (err && (err.code || err.name)) || 'unknown');
    return false;
  }
}

module.exports = { recordLogin };
