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

const RESET_PAGE = 'https://nexusnew.lol/nexus-v2/nova-senha.html';

const FRASES_NOVA_SENHA = Object.freeze({
  assunto: 'Criar uma senha nova no Nexus',
  abertura: 'Recebemos um pedido para criar uma senha nova na sua conta do Nexus.',
  botao: 'Criar senha nova',
  validade: 'O link vale por 30 minutos e só funciona uma vez.',
  naoFoiVoce: 'Se não foi você, ignore este e-mail. Sua senha continua a mesma.',
  textoLink: 'Abra este link para criar a senha nova:'
});

function verifyLink(token) {
  return VERIFY_PAGE + '#t=' + encodeURIComponent(String(token));
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function mensagem(frases, link) {
  const href = escapeHtml(link);
  const html = `<!doctype html>
<html lang="pt-BR"><body style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#111;">
<p>${frases.abertura}</p>
<p><a href="${href}" style="display:inline-block;padding:12px 20px;background:#0B5F52;color:#fff;text-decoration:none;border-radius:6px;">${frases.botao}</a></p>
<p>${frases.validade}</p>
<p>${frases.naoFoiVoce}</p>
</body></html>`;
  const text = `${frases.abertura}

${frases.textoLink}
${link}

${frases.validade}

${frases.naoFoiVoce}
`;
  return { subject: frases.assunto, html, text };
}

function verifyEmailMessage(token) {
  return mensagem(FRASES, verifyLink(token));
}

function resetLink(token) {
  return RESET_PAGE + '#t=' + encodeURIComponent(String(token));
}

function resetPasswordMessage(token) {
  return mensagem(FRASES_NOVA_SENHA, resetLink(token));
}

module.exports = { VERIFY_PAGE, RESET_PAGE, FRASES, FRASES_NOVA_SENHA, verifyLink, verifyEmailMessage, resetLink, resetPasswordMessage };
