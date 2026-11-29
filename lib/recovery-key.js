// ============================================
// NEXUS — Chave de recuperação de senha
//
// A chave é um JWT assinado com uma chave DERIVADA da chave da sessão.
// Assim ela não serve como token de login, não exige variável nova,
// não cria tabela nem coluna e não precisa de serviço de e-mail.
//
// Só os 12 primeiros caracteres do hash da senha atual viajam na chave.
// Quando a senha muda, esse pedaço muda e a chave antiga deixa de servir.
// A pessoa baixa o arquivo em Ajustes, enquanto está logada.
// ============================================

const jwt = require('jsonwebtoken');
const { createHash } = require('crypto');

const VALIDADE_DIAS = 90;
const VALIDADE = VALIDADE_DIAS + 'd';

function chaveDeAssinatura() {
  const base = String(process.env.JWT_SECRET || '');
  return createHash('sha256').update(base + ':nexus-recuperacao-v1').digest('hex');
}

function emitir(usuario) {
  const hash = String((usuario && usuario.password) || '');
  return jwt.sign({
    userId: Number(usuario && usuario.id),
    email: String((usuario && usuario.email) || '').trim().toLowerCase(),
    senha: hash.slice(0, 12),
    tipo: 'recuperacao'
  }, chaveDeAssinatura(), { expiresIn: VALIDADE, algorithm: 'HS256' });
}

function ler(token) {
  const dado = jwt.verify(String(token || ''), chaveDeAssinatura(), { algorithms: ['HS256'] });
  if (!dado || dado.tipo !== 'recuperacao') return null;
  const id = Number(dado.userId);
  if (!Number.isInteger(id) || id <= 0) return null;
  if (typeof dado.email !== 'string' || !dado.email) return null;
  if (typeof dado.senha !== 'string' || dado.senha.length < 7) return null;
  return dado;
}

module.exports = { emitir, ler, VALIDADE_DIAS };
