// ============================================
// NEXUS — O que da missão sai nas respostas (lista fechada)
//
// Auditoria do Argos (30/11), item 8: GET /api/missions e /:id devolviam
// m.*, com os contatos da Porta Aberta (user_contact e partner_contact) dos
// dois lados, antes de a porta abrir. Agora só sai o que está aqui.
// Coluna nova em missions precisa entrar numa das duas listas: o teste
// test/mission-public.test.js lê as migrações e falha se faltar.
// A lista é aplicada no JavaScript, não no SELECT: a mesma resposta funciona
// com ou sem as migrações opcionais (004, 013) aplicadas.
// ============================================

// Colunas da tabela missions que saem.
const MISSION_COLUMNS_PUBLIC = Object.freeze([
  'id', 'user_id', 'partner_id', 'title', 'category', 'description', 'daily_minimum', 'commitment_window',
  'why_it_matters', 'fallback_plan', 'proof_mode', 'study_focus', 'study_current_stage', 'study_target_outcome',
  'level', 'mode', 'match_preference', 'duration_days', 'user_score', 'partner_score', 'status', 'started_at',
  'partner_started_at', 'pair_started_at', 'ends_at', 'merged_into_id', 'created_at', 'mission_weekdays',
  'area', 'subject', 'context', 'direction', 'urge_plan', 'direction_switched_at',
  // Trocas dos dias da missão (032): [{ from_day, days }], ou null.
  'weekday_history'
]);

// Colunas da tabela missions que NUNCA saem nestas rotas.
const MISSION_COLUMNS_PRIVATE = Object.freeze(['user_contact', 'partner_contact']);

// Campos calculados nas consultas de GET /api/missions e /:id. Do registro do
// outro só o número do dia, nunca a hora: a Privacidade promete.
const MISSION_COMPUTED_PUBLIC = Object.freeze([
  'user_name', 'partner_name', 'user_avatar', 'partner_avatar', 'counterpart_user_id', 'partner_mission_id', 'match_started_at',
  'partner_last_checkin_day', 'matching_enabled'
]);

const ALLOWED = new Set([...MISSION_COLUMNS_PUBLIC, ...MISSION_COMPUTED_PUBLIC]);

function publicMission(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {};
  for (const key of Object.keys(row)) {
    if (ALLOWED.has(key)) out[key] = row[key];
  }
  return out;
}

// O «quando e onde» (commitment_window) é dado pessoal do dono da missão
// (Orfeu, 13/12): o parceiro não o vê nas respostas. O «quando der vontade,
// eu faço…» da missão de parar (urge_plan, Parte 5, 18/12) também não, nem a
// descrição da missão (context), como a Privacidade promete, nem o campo antigo
// dela (description, texto livre do app antigo; nenhuma tela o usa hoje).
// hideCommitmentWindow serve ao que vai para a IA (assistant.js e
// assistant-duo.js) e às rotas que só o dono usa; o que o par recebe passa por
// missionForViewer, abaixo.
const OWNER_ONLY_COLUMNS = Object.freeze(['commitment_window', 'urge_plan', 'context', 'description']);
function hideCommitmentWindow(mission, viewerId) {
  if (!mission || typeof mission !== 'object') return mission;
  // Sem saber quem lê, não sai.
  if (viewerId != null && Number(mission.user_id) === Number(viewerId)) return mission;
  const out = { ...mission };
  for (const coluna of OWNER_ONLY_COLUMNS) delete out[coluna];
  return out;
}

// ============================================
// O que da missão a OUTRA pessoa do par recebe: lista do que é permitido, num
// lugar só. Coluna nova não aparece para ninguém além do dono enquanto não for
// escrita aqui de propósito.
// ============================================

// Rival: quem é, como vai o placar e em que dia está. Nada do contrato nem dos
// dias da semana. Cada um tem a sua missão; na missão antiga de uma linha só,
// isto basta para registrar o dia (o servidor confere o dia livre).
const RIVAL_VISIBLE = Object.freeze([
  'id', 'user_id', 'partner_id', 'mode', 'status', 'duration_days', 'pair_started_at', 'user_score', 'partner_score',
  'user_name', 'partner_name', 'user_avatar', 'partner_avatar', 'counterpart_user_id', 'partner_mission_id',
  'match_started_at', 'partner_last_checkin_day', 'matching_enabled'
]);

// Duo: também o contrato que os dois fazem juntos, como antes. O plano se
// falhar, o estudo e o assunto o par já via (lib/duo-exit.js).
const DUO_VISIBLE = Object.freeze([
  ...RIVAL_VISIBLE,
  'title', 'category', 'direction', 'direction_switched_at', 'daily_minimum', 'why_it_matters',
  'mission_weekdays', 'weekday_history', 'started_at', 'partner_started_at', 'ends_at', 'created_at',
  'level', 'proof_mode', 'match_preference', 'merged_into_id', 'area', 'subject',
  'fallback_plan', 'study_focus', 'study_current_stage', 'study_target_outcome'
]);

const RIVAL_SET = new Set(RIVAL_VISIBLE);
const DUO_SET = new Set(DUO_VISIBLE);

// Esta pessoa pode receber este campo desta missão? Precisa de user_id e mode
// na linha. Modo que não é Duo (Rival, vazio, desconhecido): a lista menor.
function canSeeField(mission, viewerId, field) {
  if (viewerId != null && mission.user_id != null && Number(mission.user_id) === Number(viewerId)) return true;
  return (mission.mode === 'parceiro' || mission.mode === 'duo' ? DUO_SET : RIVAL_SET).has(field);
}

// A missão como esta pessoa pode recebê-la. O dono recebe a linha inteira.
function missionForViewer(mission, viewerId) {
  if (!mission || typeof mission !== 'object') return mission;
  return Object.fromEntries(Object.entries(mission).filter(([field]) => canSeeField(mission, viewerId, field)));
}

module.exports = {
  MISSION_COLUMNS_PUBLIC,
  MISSION_COLUMNS_PRIVATE,
  MISSION_COMPUTED_PUBLIC,
  OWNER_ONLY_COLUMNS,
  RIVAL_VISIBLE,
  DUO_VISIBLE,
  canSeeField,
  missionForViewer,
  publicMission,
  hideCommitmentWindow
};
