// ============================================
// NEXUS — Contexto da missão: teto do dia e «acabou de gravar»
// (ajuste do PR 63, apontado pelo Pirro, 01/12)
//
// Gravar o contexto não gasta as 4 respostas do Grande Irmão. Para isso não
// virar um chat de graça, há um teto próprio: no máximo 5 gravações por
// pessoa por dia, na MESMA janela de dia do contador do assistente (dia UTC,
// em memória, como ele). E depois de gravar, a próxima pergunta não pede o
// contexto de novo (needs_context não entra em loop).
// ============================================

const CONTEXT_SAVES_PER_DAY = 5;
const MAX_KEYS = 4000;

// A mesma janela do contador do assistente (routes/assistant.js).
function dayKey(userId, now = new Date()) {
  return String(userId) + ':' + now.toISOString().slice(0, 10);
}

const saves = new Map();
const justSaved = new Map();

function trim(map, key) {
  if (map.size <= MAX_KEYS) return;
  const day = key.slice(key.indexOf(':') + 1, key.indexOf(':') + 11);
  for (const old of map.keys()) {
    if (!old.includes(':' + day)) map.delete(old);
  }
}

// Reserva uma gravação. false = passou do teto (nada é reservado).
function reserveContextSave(userId) {
  const key = dayKey(userId);
  const used = saves.get(key) || 0;
  if (used >= CONTEXT_SAVES_PER_DAY) return false;
  saves.set(key, used + 1);
  trim(saves, key);
  return true;
}

// A gravação não aconteceu (missão não achada, erro): devolve a reserva.
function releaseContextSave(userId) {
  const key = dayKey(userId);
  const used = saves.get(key) || 0;
  if (used > 0) saves.set(key, used - 1);
}

function markContextSaved(userId, missionId) {
  const key = dayKey(userId) + ':' + String(missionId);
  justSaved.set(key, true);
  trim(justSaved, key);
}

// Se acabou de gravar o contexto desta missão hoje: true uma vez só.
function consumeContextSaved(userId, missionId) {
  const key = dayKey(userId) + ':' + String(missionId);
  if (!justSaved.has(key)) return false;
  justSaved.delete(key);
  return true;
}

// Só para os testes.
function resetContextGate() {
  saves.clear();
  justSaved.clear();
}

module.exports = {
  CONTEXT_SAVES_PER_DAY,
  dayKey,
  reserveContextSave,
  releaseContextSave,
  markContextSaved,
  consumeContextSaved,
  resetContextGate
};
