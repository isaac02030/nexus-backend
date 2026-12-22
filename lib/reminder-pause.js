// Pausa dos avisos por 24 h (N1 PR 2, 21/12).
// - A coluna users.reminders_paused_until vem da migração 027 (só escrita).
// - Quem manda a pausa é sempre a própria pessoa (a rota usa o id do token).
// - O filtro de crise pausa sozinho, sem guardar o motivo.
// - Nada aqui pode quebrar o check-in: falhas são engolidas.

const PAUSA_HORAS = 24;

// Valor da coluna (ou de to_jsonb) ainda no futuro? Puro, para testar.
function pausaAtiva(valor, now = new Date()) {
  if (valor == null || valor === '') return false;
  const fim = valor instanceof Date ? valor : new Date(valor);
  if (Number.isNaN(fim.getTime())) return false;
  return fim.getTime() > now.getTime();
}

// Lê a pausa da pessoa. Sem a 027 (42703) ou erro: sem pausa, sem quebrar.
async function lerPausa(dbLike, userId) {
  if (!userId) return null;
  try {
    const r = await dbLike.query(
      `SELECT to_jsonb(users)->>'reminders_paused_until' AS pausado_ate FROM users WHERE id = $1`,
      [userId]
    );
    return r && r.rows[0] ? r.rows[0].pausado_ate : null;
  } catch (err) {
    return null;
  }
}

// Para o agendador: true = não mandar aviso para esta pessoa agora.
// - Pausa ativa: silêncio.
// - Coluna ausente (42703, antes da 027): sem pausa, avisos seguem.
// - Qualquer outro erro ao ler: silêncio naquela rodada (pedido da Lanterna:
//   falha cai em silêncio, nunca em aviso). Sem log: nada sobre a pessoa.
async function avisosEmSilencio(dbLike, userId, now = new Date()) {
  try {
    const r = await dbLike.query(
      `SELECT to_jsonb(users)->>'reminders_paused_until' AS pausado_ate FROM users WHERE id = $1`,
      [userId]
    );
    return pausaAtiva(r && r.rows[0] ? r.rows[0].pausado_ate : null, now);
  } catch (err) {
    return !(err && err.code === '42703');
  }
}

// Pausa 24 h (botão ou crise). Nunca lança.
async function pausarAvisos(dbLike, userId, horas = PAUSA_HORAS) {
  if (!userId) return false;
  try {
    await dbLike.query(
      `UPDATE users SET reminders_paused_until = GREATEST(coalesce(reminders_paused_until, now()), now() + make_interval(hours => $2))
       WHERE id = $1`,
      [userId, horas]
    );
    return true;
  } catch (err) {
    return false;
  }
}

// Retomar: limpa a pausa. Nunca lança.
async function retomarAvisos(dbLike, userId) {
  if (!userId) return false;
  try {
    await dbLike.query(
      `UPDATE users SET reminders_paused_until = NULL WHERE id = $1`,
      [userId]
    );
    return true;
  } catch (err) {
    return false;
  }
}

// Gancho do filtro de crise: pausa sem guardar o motivo. Falha não quebra nada.
async function pausarAvisosPorCrise(dbLike, userId) {
  return pausarAvisos(dbLike, userId, PAUSA_HORAS);
}

module.exports = {
  PAUSA_HORAS,
  pausaAtiva,
  lerPausa,
  avisosEmSilencio,
  pausarAvisos,
  retomarAvisos,
  pausarAvisosPorCrise
};
