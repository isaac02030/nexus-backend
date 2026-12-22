// ============================================
// NEXUS — Limites do envio de e-mail (senha por e-mail, PR 2)
//
// Sem migração: contagem em memória, por processo (mesmo molde de
// lib/block-list-limit.js). Plano grátis do Resend: 100 por dia (zera à
// meia-noite UTC). Por isso:
//   por pessoa  3 por hora e 6 por dia
//   por IP      10 por hora
//   total       80 por dia (dia UTC, como o Resend)
//   confirmar (POST /email/verify) 30 por hora por IP
// Reiniciar o servidor zera as contagens: o total de 80 pode passar se o
// servidor reiniciar no mesmo dia. O Resend recusa acima de 100 (429), e
// aí a rota responde 503 calmo. Contagem exata exigiria uma tabela.
// ============================================

const LIMITS = Object.freeze({
  personHour: { limit: 3, windowMs: 60 * 60 * 1000 },
  personDay: { limit: 6, windowMs: 24 * 60 * 60 * 1000 },
  ipHour: { limit: 10, windowMs: 60 * 60 * 1000 },
  verifyIpHour: { limit: 30, windowMs: 60 * 60 * 1000 }
});
const DAILY_TOTAL = 80;
const MAX_TRACKED = 10000;

const buckets = new Map();
let daily = { day: null, count: 0 };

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

// Confere tudo antes; só conta se todos deixarem (pedido recusado não gasta).
// Devolve { ok, retryAfter, scope }.
function consumeSend(userId, ip, now = Date.now()) {
  const checks = [
    ['person', `ph:${Number(userId)}`, LIMITS.personHour],
    ['person', `pd:${Number(userId)}`, LIMITS.personDay],
    ['ip', `ih:${String(ip || '?')}`, LIMITS.ipHour]
  ];
  for (const [scope, key, rule] of checks) {
    const r = peek(key, rule, now);
    if (!r.ok) return { ok: false, retryAfter: r.retryAfter, scope };
  }
  const day = utcDay(now);
  if (daily.day !== day) daily = { day, count: 0 };
  if (daily.count >= DAILY_TOTAL) {
    const next = Date.parse(day + 'T00:00:00Z') + 24 * 60 * 60 * 1000;
    return { ok: false, retryAfter: Math.max(1, Math.ceil((next - now) / 1000)), scope: 'daily' };
  }
  for (const [, key, rule] of checks) bump(key, rule, now);
  daily.count += 1;
  return { ok: true, retryAfter: 0, scope: null };
}

function consumeVerify(ip, now = Date.now()) {
  const key = `vh:${String(ip || '?')}`;
  const r = peek(key, LIMITS.verifyIpHour, now);
  if (!r.ok) return r;
  bump(key, LIMITS.verifyIpHour, now);
  return { ok: true, retryAfter: 0 };
}

// IP de quem pede. Atrás de um proxy (Railway) o último endereço de
// X-Forwarded-For é o que o proxy viu [hipótese: um salto só]. Sem o
// cabeçalho, o endereço da conexão.
function clientIp(req) {
  const xff = req && req.headers && req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const parts = xff.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1].slice(0, 64);
  }
  return String((req && req.socket && req.socket.remoteAddress) || '?').slice(0, 64);
}

function resetForTests() {
  buckets.clear();
  daily = { day: null, count: 0 };
}

module.exports = { LIMITS, DAILY_TOTAL, consumeSend, consumeVerify, clientIp, resetForTests };
