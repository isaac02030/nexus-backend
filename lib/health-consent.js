// ============================================
// NEXUS — Consentimento para dado de saúde da missão de parar
//
// Parte 5 (18/12), parecer do Pirro (legal/parte-5-missao-parar.md, no
// conselho): o «quando der vontade, eu faço…» (missions.urge_plan) e a marca
// «passei do limite» (checkins.relapse) podem revelar saúde (fumo, álcool,
// aposta). Só são gravados com um sim explícito e separado (tela 5-C). Sem
// ele, a missão de parar funciona: o limite por dia e a troca única NÃO
// dependem deste consentimento.
//
// Migração 026: users.health_consent_at (quando autorizou, hora do servidor)
// e users.health_consent_version (texto que a pessoa viu). NULL = não
// autorizou. Retirar volta as duas a NULL e apaga o plano e as marcas.
// Antes da 026, to_jsonb(users) não tem a chave: vale «não autorizou» e as
// rotas que gravam respondem 503 calmo (lado seguro).
// ============================================

// Versão do texto da tela 5-C. Sobe quando o texto mudar.
const HEALTH_CONSENT_VERSION = 'saude-parar-1';

// Frases: PROPOSTAS para o sim do dono do projeto.
const HEALTH_CONSENT_LOAD_ERROR = 'Não foi possível carregar sua escolha sobre o plano e o limite. Tente de novo.';
const HEALTH_CONSENT_SAVE_ERROR = 'Não foi possível guardar sua escolha. Tente de novo.';
const HEALTH_CONSENT_BODY_ERROR = 'Escolha não reconhecida. Marque a caixa e toque em Continuar.';
const HEALTH_CONSENT_UNAVAILABLE = 'Ainda não dá para guardar esta escolha. Tente de novo mais tarde.';
const URGE_PLAN_CONSENT_MESSAGE = 'O «quando der vontade» só é guardado com a sua autorização. Sem ela, a missão de parar funciona sem esse texto.';
const RELAPSE_CONSENT_MESSAGE = 'A marca «passei do limite» só é guardada com a sua autorização. Você pode registrar o dia normalmente.';

// lock = 'share' trava a linha da pessoa até o fim da transação: uma retirada
// ao mesmo tempo espera (e apaga o que este pedido gravou) ou termina antes
// (e este pedido já lê o «não»). Mesma ordem do consentimento da nota.
function healthConsentSelectSql(lock) {
  return `SELECT (to_jsonb(users) ? 'health_consent_at') AS has_column,
                 to_jsonb(users) ->> 'health_consent_at' AS decided_at,
                 to_jsonb(users) ->> 'health_consent_version' AS version
          FROM users
          WHERE id = $1${lock === 'share' ? '\n          FOR SHARE' : lock === 'update' ? '\n          FOR UPDATE' : ''}`;
}

function healthConsentPayload(row) {
  const granted = Boolean(row && row.decided_at);
  return {
    health_consent: granted ? 'yes' : null,
    decided_at: granted ? new Date(row.decided_at).toISOString() : null,
    version: granted ? (row.version || null) : null
  };
}

// { available, granted }: available = a 026 existe; granted = autorizou.
async function healthConsentState(executor, userId, { lock } = {}) {
  const result = await executor.query(healthConsentSelectSql(lock), [userId]);
  const row = result.rows[0];
  return {
    available: Boolean(row && row.has_column === true),
    granted: Boolean(row && row.has_column === true && row.decided_at)
  };
}

module.exports = {
  HEALTH_CONSENT_VERSION,
  HEALTH_CONSENT_LOAD_ERROR,
  HEALTH_CONSENT_SAVE_ERROR,
  HEALTH_CONSENT_BODY_ERROR,
  HEALTH_CONSENT_UNAVAILABLE,
  URGE_PLAN_CONSENT_MESSAGE,
  RELAPSE_CONSENT_MESSAGE,
  healthConsentSelectSql,
  healthConsentPayload,
  healthConsentState
};
