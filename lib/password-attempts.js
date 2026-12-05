// ============================================
// NEXUS — Limite de tentativas de senha (login e exclusão da conta)
//
// Sem pacote novo. Conta as senhas erradas por chave, na memória do
// processo: 5 erradas em 15 minutos bloqueiam por 15 minutos (429).
// A senha certa zera a contagem. No login a chave é o e-mail exatamente como
// foi digitado (com o prefixo "login:"); na exclusão é o id da conta. Assim
// um bloqueio no login não apaga a contagem da exclusão, nem trava outra conta.
// Um bloqueio ativo nunca é removido para abrir espaço: quem manda muitos
// e-mails diferentes não pode soltar a conta que está travada.
// Reiniciar o servidor zera tudo; é um freio, não uma trava perfeita.
// ============================================

const MAX_WRONG = 5;
const WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED = 10000;

const attempts = new Map();

function current(key, now) {
  const entry = attempts.get(key);
  if (!entry) return null;
  if (entry.lockedUntil && entry.lockedUntil > now) return entry;
  if (!entry.lockedUntil && now - entry.firstAt <= WINDOW_MS) return entry;
  attempts.delete(key);
  return null;
}

// Segundos até poder tentar de novo, ou 0 se pode tentar agora.
function lockedForSeconds(key, now = Date.now()) {
  const entry = current(key, now);
  if (!entry || !entry.lockedUntil) return 0;
  return Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000));
}

function recordWrong(key, now = Date.now()) {
  let entry = current(key, now);
  if (!entry) {
    if (attempts.size >= MAX_TRACKED) {
      // Limpa primeiro o que já venceu.
      for (const [k] of attempts) current(k, now);
      if (attempts.size >= MAX_TRACKED) {
        // Nunca tira um bloqueio ativo. Tira a entrada mais antiga que
        // ainda não travou; se todas estiverem travadas, não registra a
        // nova. Assim uma inundação de e-mails não libera uma conta.
        let maisAntigo = null;
        for (const [k, v] of attempts) {
          if (v.lockedUntil) continue;
          if (!maisAntigo || v.firstAt < attempts.get(maisAntigo).firstAt) maisAntigo = k;
        }
        if (!maisAntigo) return lockedForSeconds(key, now);
        attempts.delete(maisAntigo);
      }
    }
    entry = { count: 0, firstAt: now, lockedUntil: 0 };
    attempts.set(key, entry);
  }
  entry.count += 1;
  if (entry.count >= MAX_WRONG) entry.lockedUntil = now + WINDOW_MS;
  return lockedForSeconds(key, now);
}

function clearAttempts(key) {
  attempts.delete(key);
}

function resetAllAttempts() {
  attempts.clear();
}

module.exports = { MAX_WRONG, WINDOW_MS, lockedForSeconds, recordWrong, clearAttempts, resetAllAttempts };
