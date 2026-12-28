// ============================================
// NEXUS — A janela de cada par numa missão
//
// A MESMA missão pode ter um par depois do outro: um Duo por convite, depois um
// Rival por mission_matches, depois a primeira pessoa de volta. A mensagem não
// diz para quem foi. Aqui se responde: esta pessoa era o par de quem escreveu,
// na hora em que a mensagem foi escrita?
//
// Janela: do início do par DELA (incluído) até o início do par seguinte daquela
// missão (não incluído), ou até o fim registrado, se veio antes. Vale o mesmo
// para quem saiu e para quem é par hoje. Sem início registrado: não.
// Dois pares diferentes com o mesmo início: não se sabe de quem é, então não.
//
// Inícios registrados: convite usado (Duo e Rival), mission_matches e, no Duo
// de hoje, missions.pair_started_at. Convite usado por quem excluiu a conta
// fica sem o nome, e o match de quem excluiu deixa uma marca igual
// (lib/account-deletion.js): sem elas, a janela anterior cresceria.
// ============================================

// Um registro de par por linha. m: a missão. member: serve para dizer quem era o
// par; o convite de Rival só marca o início (o fim está em mission_matches).
const pairsSql = (m) => `
  SELECT i.created_by AS a, i.used_by AS b, i.used_at::timestamp AS since, NULL::timestamp AS until, i.kind = 'duo' AS member
  FROM mission_invites i WHERE i.mission_id = ${m} AND i.used_at IS NOT NULL
  UNION ALL
  SELECT ma.user_id, mb.user_id, mm.started_at, mm.ended_at, mm.status = 'active' OR mm.ended_at IS NOT NULL
  FROM mission_matches mm
  JOIN missions ma ON ma.id = mm.mission_a_id
  JOIN missions mb ON mb.id = mm.mission_b_id
  WHERE ${m} IN (mm.mission_a_id, mm.mission_b_id)
  UNION ALL
  SELECT d.user_id, d.partner_id, d.pair_started_at, NULL, true
  FROM missions d
  WHERE d.id = ${m} AND d.partner_id IS NOT NULL AND d.pair_started_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM mission_matches x WHERE x.status = 'active' AND d.id IN (x.mission_a_id, x.mission_b_id))`;

// message: apelido da linha de messages. person: o parâmetro de quem pede.
// Nomes fixos do código, nunca do pedido.
const inPairWindowSql = (message, person) => `EXISTS (
  SELECT 1 FROM (${pairsSql(`${message}.mission_id`)}) p
  WHERE p.member AND ${person} IN (p.a, p.b) AND ${message}.sender_id IN (p.a, p.b)
    AND ${message}.created_at >= p.since
    AND (p.until IS NULL OR ${message}.created_at <= p.until)
    AND NOT EXISTS (
      SELECT 1 FROM (${pairsSql(`${message}.mission_id`)}) n
      WHERE n.since <= ${message}.created_at
        AND (n.since > p.since OR (n.since = p.since
          AND (LEAST(n.a, n.b), GREATEST(n.a, n.b)) IS DISTINCT FROM (LEAST(p.a, p.b), GREATEST(p.a, p.b))))
    ))`;

module.exports = { inPairWindowSql };
