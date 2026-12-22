// ============================================
// NEXUS — Texto do e-mail de confirmação (pt-BR; frases para o sim do dono)
// Curto, sem nome de missão, sem apelido, sem dado sensível. HTML simples
// (sem imagem, sem pixel, sem script) e texto puro.
// ============================================

// Página do site que vai ler o token depois do # (será feita depois).
const VERIFY_PAGE = 'https://nexusnew.lol/nexus-v2/confirmar-email.html';

const FRASES = Object.freeze({
  assunto: 'Confirme seu e-mail no Nexus',
  abertura: 'Oi! Toque no botão abaixo para confirmar este e-mail no Nexus.',
  botao: 'Confirmar e-mail',
  validade: 'O link vale por 30 minutos.',
  naoFoiVoce: 'Se não foi você que pediu, ignore este e-mail. Nada muda na sua conta.',
  textoLink: 'Abra este link para confirmar:'
});

function verifyLink(token) {
  return VERIFY_PAGE + '#t=' + encodeURIComponent(String(token));
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function verifyEmailMessage(token) {
  const link = verifyLink(token);
  const href = escapeHtml(link);
  const html = `<!doctype html>
<html lang="pt-BR"><body style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#111;">
<p>${FRASES.abertura}</p>
<p><a href="${href}" style="display:inline-block;padding:12px 20px;background:#0B5F52;color:#fff;text-decoration:none;border-radius:6px;">${FRASES.botao}</a></p>
<p>${FRASES.validade}</p>
<p>${FRASES.naoFoiVoce}</p>
</body></html>`;
  const text = `${FRASES.abertura}

${FRASES.textoLink}
${link}

${FRASES.validade}

${FRASES.naoFoiVoce}
`;
  return { subject: FRASES.assunto, html, text };
}

module.exports = { VERIFY_PAGE, FRASES, verifyLink, verifyEmailMessage };
