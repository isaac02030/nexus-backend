// ============================================
// NEXUS — Envio de e-mail pela API HTTP do Resend (senha por e-mail, PR 2)
//
// Sem pacote novo: fetch do Node, POST https://api.resend.com/emails com
// Authorization: Bearer <RESEND_API_KEY> e JSON { from, to, subject, html,
// text } (documentação oficial: resend.com/docs/api-reference/emails/send-email).
// - Sem RESEND_API_KEY: não envia nada (reason 'not_configured'); quem
//   chama responde 503 calmo e o resto do app segue igual.
// - Remetente por EMAIL_FROM (padrão abaixo).
// - Tempo limite curto (5 s).
// - Nunca vai para o log: e-mail, token, link, corpo do e-mail nem corpo da
//   resposta do Resend. Só o motivo curto (ex.: 'http_429', 'timeout').
// - Rastreio de abertura e clique: no Resend é por domínio e vem desligado;
//   este código não liga nada (manter desligado no painel).
// ============================================

const RESEND_URL = 'https://api.resend.com/emails';
const DEFAULT_FROM = 'Nexus <ola@mail.nexusnew.lol>';
const TIMEOUT_MS = 5000;

function emailConfigured(env = process.env) {
  return typeof env.RESEND_API_KEY === 'string' && env.RESEND_API_KEY.trim().length > 0;
}

function emailFrom(env = process.env) {
  const v = typeof env.EMAIL_FROM === 'string' ? env.EMAIL_FROM.trim() : '';
  return v || DEFAULT_FROM;
}

// Devolve { ok: true } ou { ok: false, reason }. Nunca lança.
// idempotencyKey (opcional, até 256 letras): repetir a mesma em 24 h não envia de novo.
async function sendEmail({ to, subject, html, text, idempotencyKey }, { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  if (!emailConfigured(env)) return { ok: false, reason: 'not_configured' };
  let reason;
  const controle = new AbortController();
  const relogio = setTimeout(() => controle.abort(), timeoutMs);
  try {
    const res = await fetchImpl(RESEND_URL, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + env.RESEND_API_KEY.trim(),
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
      },
      body: JSON.stringify({ from: emailFrom(env), to: [to], subject, html, text }),
      signal: controle.signal
    });
    if (res && res.ok) return { ok: true };
    reason = 'http_' + (res && Number(res.status) ? Number(res.status) : 'x');
  } catch (err) {
    reason = err && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'timeout' : 'network';
  } finally {
    clearTimeout(relogio);
  }
  console.warn('E-mail não enviado:', reason);
  return { ok: false, reason };
}

module.exports = { sendEmail, emailConfigured, emailFrom, RESEND_URL, DEFAULT_FROM, TIMEOUT_MS };
