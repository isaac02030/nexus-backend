// ============================================
// NEXUS — Recuperação de senha pela chave baixada em Ajustes
//
// Sem e-mail, sem pacote novo, sem migração e sem coluna nova.
// A chave é de uso único na prática: a troca exige que o hash atual
// continue igual ao da chave, e o hash muda no UPDATE.
// ============================================

const express = require('express');
const bcrypt = require('bcryptjs');
const { db } = require('../lib/db');
const auth = require('../middleware/auth');
const { emitir, ler, VALIDADE_DIAS } = require('../lib/recovery-key');
const { gravarNovaSenha, PASSWORD_VERSION_SQL, normalizarVersao } = require('../lib/password-sessions');
const { lockedForSeconds, recordWrong, clearAttempts } = require('../lib/password-attempts');

const router = express.Router();

const ERRO_CHAVE = 'Chave inválida ou vencida. Confira o arquivo salvo.';
const ERRO_INDISPONIVEL = 'Não foi possível trocar a senha agora. Tente de novo em instantes.';

function emailValido(email) {
  return typeof email === 'string' && email.length <= 255 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function chaveDeTentativa(email) {
  return 'recuperacao:' + email;
}

function bloqueio(res, segundos) {
  res.set('Retry-After', String(segundos));
  return res.status(429).json({
    error: 'Muitas tentativas com a chave errada. Tente de novo em 15 minutos.',
    code: 'too_many_attempts'
  });
}

function chaveRecusada(res, tentativa) {
  const segundos = recordWrong(tentativa);
  if (segundos) return bloqueio(res, segundos);
  return res.status(400).json({ error: ERRO_CHAVE, code: 'invalid_recovery_key' });
}

// POST /api/users/recovery-key — com sessão. Devolve a chave uma vez.
router.post('/recovery-key', auth, async (req, res) => {
  try {
    // O hash e a versão da senha na MESMA consulta: se a senha mudou depois
    // do auth deste pedido, a sessão já é antiga e não leva chave (028).
    const result = await db.query(
      `SELECT id, email, password, ${PASSWORD_VERSION_SQL} AS password_changed_ms
       FROM users WHERE id = $1`,
      [req.user.userId]
    );
    const usuario = result.rows[0];
    if (!usuario || normalizarVersao(usuario.password_changed_ms) !== req.passwordVersion) {
      return res.status(401).json({ error: 'Sessão encerrada. Entre de novo.', code: 'session_ended' });
    }
    return res.json({ key: emitir(usuario), days: VALIDADE_DIAS });
  } catch (err) {
    return res.status(500).json({ error: 'Não foi possível criar a chave agora. Tente de novo em instantes.' });
  }
});

// POST /api/users/recover — sem sessão. Corpo: { email, key, password }.
router.post('/recover', async (req, res) => {
  const corpo = req.body || {};
  const emailDigitado = typeof corpo.email === 'string' ? corpo.email.trim() : '';
  const email = emailDigitado.toLowerCase();
  const senha = typeof corpo.password === 'string' ? corpo.password : '';
  const chave = typeof corpo.key === 'string' ? corpo.key.trim() : '';

  if (!emailValido(email) || !chave || !senha) {
    return res.status(400).json({ error: 'Preencha o e-mail, a chave e a nova senha.' });
  }
  if (senha.length < 6) {
    return res.status(400).json({ error: 'Password deve ter pelo menos 6 caracteres.' });
  }
  if (senha.length > 200) {
    return res.status(400).json({ error: 'Password deve ter no máximo 200 caracteres.' });
  }

  const tentativa = chaveDeTentativa(email);
  const travado = lockedForSeconds(tentativa);
  if (travado) return bloqueio(res, travado);

  let dado;
  try {
    dado = ler(chave);
  } catch (err) {
    dado = null;
  }
  if (!dado || dado.email !== email) return chaveRecusada(res, tentativa);

  let usuario;
  try {
    const resultado = await db.query(
      'SELECT id, email, password FROM users WHERE id = $1',
      [dado.userId]
    );
    usuario = resultado.rows[0];
  } catch (err) {
    return res.status(503).json({ error: ERRO_INDISPONIVEL, code: 'recovery_unavailable' });
  }

  // Mesma resposta para conta excluída, e-mail diferente e chave já usada.
  const hashAtual = usuario ? String(usuario.password || '') : '';
  if (!hashAtual || String(usuario.email).trim().toLowerCase() !== email ||
      !hashAtual.startsWith(dado.senha)) {
    return chaveRecusada(res, tentativa);
  }

  if (await bcrypt.compare(senha, hashAtual)) {
    return res.status(400).json({ error: 'Escolha uma senha diferente da atual.', code: 'same_password' });
  }

  try {
    const hashNovo = await bcrypt.hash(senha, 10);
    // Grava também a hora da troca: as sessões abertas antes param de
    // valer (migração 028). Sem a 028, grava só a senha, como antes.
    const atualiza = await gravarNovaSenha(db, { userId: usuario.id, hashNovo, hashAtual });
    if (!atualiza.rows.length) return chaveRecusada(res, tentativa);
  } catch (err) {
    return res.status(503).json({ error: ERRO_INDISPONIVEL, code: 'recovery_unavailable' });
  }

  clearAttempts(tentativa);
  clearAttempts('login:' + emailDigitado);
  clearAttempts('login:' + email);
  return res.json({ ok: true });
});

module.exports = router;
