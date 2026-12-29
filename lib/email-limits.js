// ============================================
// NEXUS — Limites do envio de e-mail (senha por e-mail, PR 2)
//
// Sem migração: contagem em memória, por processo (mesmo molde de
// lib/block-list-limit.js). Plano grátis do Resend: 100 por dia (zera à
// meia-noite UTC). Por isso:
//   por pessoa  3 por hora e 6 por dia
//   por destinatário (e-mail em minúsculas, sem espaços; guardado só como
//                resumo sha256, nunca em claro) 3 por hora e 6 por dia
//   por IP      10 por hora
//   total       80 por dia (dia UTC, como o Resend), dividido em duas
//               cotas: confirmar e-mail até 50, esqueci a senha até 30, para
//               contas descartáveis não esgotarem a recuperação
//   esqueci a senha tem contadores PRÓPRIOS (nada dividido com o confirmar):
//               pedir 10 por hora por IP (antes de procurar a conta) e, por
//               destinatário, numa janela de 24 h: 3 envios com 15 min entre
//               eles e, depois, 1 a cada 3 h (no máximo ~10 por dia). Um
//               estranho não trava a dona por um dia nem gasta os 30 do dia
//               com um endereço só
//   aviso de decisão até 10 por dia, e só na folga dos 20 que as duas cotas
//               deixam: o que o aviso à equipe já usou sai dessa folga
//   aviso à equipe (lib/report-notice.js) sem cota própria (até 2 por hora),
//               mas entra na conta
//   tudo junto  no máximo 100 por dia, o que o Resend aceita
//   confirmar (POST /email/verify) 30 por hora por IP
//   esqueci a senha: trocar 30 por hora por IP
// Reiniciar o servidor zera as contagens: o total pode passar se o
// servidor reiniciar no mesmo dia. O Resend recusa acima de 100 (429), e
// aí a rota responde 503 calmo. Contagem exata exigiria uma tabela.
// ============================================

const { createHash } = require('crypto');

const LIMITS = Object.freeze({
  personHour: { limit: 3, windowMs: 60 * 60 * 1000 },
  personDay: { limit: 6, windowMs: 24 * 60 * 60 * 1000 },
  ipHour: { limit: 10, windowMs: 60 * 60 * 1000 },
  verifyIpHour: { limit: 30, windowMs: 60 * 60 * 1000 },
  // Esqueci a senha (PR 3): pedir um link e trocar com o token, por IP.
  forgotIpHour: { limit: 10, windowMs: 60 * 60 * 1000 },
  resetIpHour: { limit: 30, windowMs: 60 * 60 * 1000 }
});
const DAILY_TOTAL = 80;
const DAILY_SHARE = Object.freeze({ confirmar: 50, esqueci: 30 });
const RESEND_DAILY = 100;
const DECISION_DAILY = 10;
const MAX_TRACKED = 10000;
// Esqueci a senha, por destinatário (janela móvel de 24 h).
const FORGOT_WINDOW_MS = 24 * 60 * 60 * 1000;
const FORGOT_FAST_SENDS = 3;
const FORGOT_FAST_GAP_MS = 15 * 60 * 1000;
const FORGOT_SLOW_GAP_MS = 3 * 60 * 60 * 1000;
const forgotSends = new Map();

const buckets = new Map();
const emptyDay = (day) => ({ day, confirmar: 0, esqueci: 0, decisao: 0, equipe: 0 });
let daily = emptyDay(null);

function utcDay(now) {
  return new Date(now).toISOString().slice(0, 10);
}

function peek(key, { limit, windowMs }, now) {
  const entry = buckets.get(key);
  if (!entry || now - entry.firstAt >= windowMs) return { ok: true, retryAfter: 0 };
  if (entry.count >= limit) return { ok: false, retryAfter: Math.max(1, Math.ceil((entry.firstAt + windowMs - now) / 1000)) };
  return { ok: true, retryAfter: 0 };
}

function bump(key, { windowMs }, now) {
  let entry = buckets.get(key);
  if (entry && now - entry.firstAt >= windowMs) entry = null;
  if (!entry) {
    if (buckets.size >= MAX_TRACKED) {
      for (const [k, e] of buckets) if (now - e.firstAt >= 24 * 60 * 60 * 1000) buckets.delete(k);
      if (buckets.size >= MAX_TRACKED) buckets.delete(buckets.keys().next().value);
    }
    entry = { count: 0, firstAt: now };
    buckets.set(key, entry);
  }
  entry.count += 1;
}

// Resumo do destinatário: o mesmo endereço com maiúsculas ou espaços
// diferentes conta junto. Só o resumo fica na memória.
function recipientKey(email) {
  const normal = String(email || '').trim().toLowerCase();
  return createHash('sha256').update('nexus-limite-email:' + normal).digest('base64url').slice(0, 22);
}

// Confere tudo antes; só conta se todos deixarem (pedido recusado não gasta).
// userId pode faltar (esqueci a senha sem conta): aí conta só destinatário,
// IP e total. Devolve { ok, retryAfter, scope }.
function consumeSend(userId, ip, email, now = Date.now()) {
  const checks = [];
  if (userId != null) {
    checks.push(['person', `ph:${Number(userId)}`, LIMITS.personHour]);
    checks.push(['person', `pd:${Number(userId)}`, LIMITS.personDay]);
  }
  if (email) {
    const r = recipientKey(email);
    checks.push(['recipient', `rh:${r}`, LIMITS.personHour]);
    checks.push(['recipient', `rd:${r}`, LIMITS.personDay]);
  }
  checks.push(['ip', `ih:${String(ip || '?')}`, LIMITS.ipHour]);
  for (const [scope, key, rule] of checks) {
    const r = peek(key, rule, now);
    if (!r.ok) return { ok: false, retryAfter: r.retryAfter, scope };
  }
  const cota = dailyCheck('confirmar', now);
  if (!cota.ok) return cota;
  for (const [, key, rule] of checks) bump(key, rule, now);
  daily.confirmar += 1;
  return { ok: true, retryAfter: 0, scope: null };
}

function dailyCheck(kind, now) {
  const day = utcDay(now);
  if (daily.day !== day) daily = emptyDay(day);
  const { confirmar, esqueci, decisao, equipe } = daily;
  const full = confirmar + esqueci + decisao + equipe >= RESEND_DAILY
    || (kind in DAILY_SHARE && daily[kind] >= DAILY_SHARE[kind])
    || (kind === 'decisao' && (decisao >= DECISION_DAILY || decisao + equipe >= RESEND_DAILY - DAILY_TOTAL));
  if (full) {
    const next = Date.parse(day + 'T00:00:00Z') + 24 * 60 * 60 * 1000;
    return { ok: false, retryAfter: Math.max(1, Math.ceil((next - now) / 1000)), scope: 'daily' };
  }
  return { ok: true, retryAfter: 0, scope: null };
}

// Envio do «esqueci a senha», depois da resposta. Contadores próprios:
// por destinatário (3 com 15 min entre eles, depois 1 a cada 3 h, em 24 h)
// e a cota diária do esqueci. Não toca em nenhum contador do confirmar.
function consumeForgotSend(email, now = Date.now()) {
  const key = `fr:${recipientKey(email)}`;
  const recentes = (forgotSends.get(key) || []).filter((t) => now - t < FORGOT_WINDOW_MS);
  const ultimo = recentes.length ? recentes[recentes.length - 1] : null;
  const intervalo = recentes.length < FORGOT_FAST_SENDS ? FORGOT_FAST_GAP_MS : FORGOT_SLOW_GAP_MS;
  if (ultimo !== null && now - ultimo < intervalo) {
    return { ok: false, retryAfter: Math.max(1, Math.ceil((ultimo + intervalo - now) / 1000)), scope: 'recipient' };
  }
  const cota = dailyCheck('esqueci', now);
  if (!cota.ok) return cota;
  if (!forgotSends.has(key) && forgotSends.size >= MAX_TRACKED) {
    for (const [k, lista] of forgotSends) if (!lista.length || now - lista[lista.length - 1] >= FORGOT_WINDOW_MS) forgotSends.delete(k);
    if (forgotSends.size >= MAX_TRACKED) forgotSends.delete(forgotSends.keys().next().value);
  }
  recentes.push(now);
  forgotSends.set(key, recentes);
  daily.esqueci += 1;
  return { ok: true, retryAfter: 0, scope: null };
}

// Os dois avisos: só a conta do dia. O que o Resend recusou não saiu: devolve.
function consumeDaily(kind, now = Date.now()) {
  const cota = dailyCheck(kind, now);
  if (cota.ok) daily[kind] += 1;
  return cota;
}

function giveBackDaily(kind, now = Date.now()) {
  if (daily.day === utcDay(now) && daily[kind] > 0) daily[kind] -= 1;
}

const consumeDecisionSend = (now) => consumeDaily('decisao', now);
const giveBackDecisionSend = (now) => giveBackDaily('decisao', now);
const consumeTeamNotice = (now) => consumeDaily('equipe', now);
const giveBackTeamNotice = (now) => giveBackDaily('equipe', now);

function consumeIp(prefix, rule, ip, now) {
  const key = `${prefix}:${String(ip || '?')}`;
  const r = peek(key, rule, now);
  if (!r.ok) return r;
  bump(key, rule, now);
  return { ok: true, retryAfter: 0 };
}

function consumeVerify(ip, now = Date.now()) {
  return consumeIp('vh', LIMITS.verifyIpHour, ip, now);
}

function consumeForgot(ip, now = Date.now()) {
  return consumeIp('fh', LIMITS.forgotIpHour, ip, now);
}

function consumeReset(ip, now = Date.now()) {
  return consumeIp('rsh', LIMITS.resetIpHour, ip, now);
}

// IP de quem pede. No Railway, a borda manda o IP do cliente em
// X-Real-IP (docs.railway.com/networking/public-networking/specs-and-limits).
// Só confiamos nele quando o servidor está no Railway (RAILWAY_ENVIRONMENT_ID
// existe); fora dele, qualquer um forjaria o cabeçalho, então vale o
// endereço da conexão. X-Forwarded-For é sempre ignorado.
// [DESCONHECIDO] se a borda sobrescreve um X-Real-IP mandado pelo cliente.
function clientIp(req, env = process.env) {
  const socketIp = String((req && req.socket && req.socket.remoteAddress) || '?').slice(0, 64);
  if (!env.RAILWAY_ENVIRONMENT_ID) return socketIp;
  const real = req && req.headers && req.headers['x-real-ip'];
  if (typeof real === 'string' && /^[0-9a-fA-F:.]{2,45}$/.test(real.trim())) return real.trim();
  return socketIp;
}

function resetForTests() {
  buckets.clear();
  forgotSends.clear();
  daily = emptyDay(null);
}

module.exports = {
  RESEND_DAILY, DECISION_DAILY, consumeDecisionSend, giveBackDecisionSend, consumeTeamNotice, giveBackTeamNotice,
  LIMITS, DAILY_TOTAL, DAILY_SHARE, consumeSend, consumeForgotSend, consumeVerify, consumeForgot, consumeReset, clientIp, recipientKey, resetForTests
};
