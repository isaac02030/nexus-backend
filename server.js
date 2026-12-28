// ============================================
// NEXUS — Servidor Principal
// Node.js + Express
// ============================================

const express = require('express');
const cors    = require('cors');
const { buildAllowedOrigins } = require('./lib/allowed-origins');
const { errorHandler } = require('./lib/error-handler');
const { checkStartupConfig } = require('./lib/startup-config');
require('dotenv').config();

// Antes de carregar as rotas (que abrem o Pool do banco): em produção, sem
// segredos fortes e distintos ou sem TLS no banco, o servidor não sobe.
if (require.main === module) {
  const { errors, warnings } = checkStartupConfig(process.env);
  for (const warning of warnings) console.warn(`Aviso: ${warning}`);
  if (errors.length) {
    console.error('O servidor não vai subir. Corrija nas variáveis de ambiente:');
    for (const error of errors) console.error(`- ${error}`);
    process.exit(1);
  }
}

const app  = express();
const PORT = process.env.PORT || 3000;
// Em producao, so o site publicado. Fora dela, entram as origens locais.
const ALLOWED_ORIGINS = buildAllowedOrigins(process.env.NODE_ENV);

// --- /health: o servidor e o banco respondem? (aviso de queda) ---
// Antes dos middlewares: não lê corpo nem depende da lista de origens.
const { db } = require('./lib/db');
const { createHealthCheck, healthHandler } = require('./lib/health');
app.get('/health', healthHandler(createHealthCheck({ query: (q) => db.query(q) })));

// ============================================
// MIDDLEWARES
// São funções que correm em cada pedido
// antes de chegar à rota final
// ============================================
// Área sensível: a lista é fechada. O pacote cors, com a lista escrita,
// deixa de espelhar o que o navegador pedir. Falta Authorization ou
// Content-Type e o site atual para de entrar. Falta X-Timezone e o
// navegador bloqueia o fuso do dia antes de o pedido sair.
// X-Timezone não é gravado. Só diz o fuso desta chamada.
const ALLOWED_CORS_HEADERS = ['Authorization', 'Content-Type', 'X-Timezone'];

app.use(cors({
  origin(origin, callback) {
    if (!origin || ALLOWED_ORIGINS.has(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Origem nao autorizada pelo CORS.'));
  },
  credentials: false,
  allowedHeaders: ALLOWED_CORS_HEADERS
}));
app.use(express.json({ limit: '1mb' }));       // Traduz JSON dos pedidos automaticamente

// ============================================
// ROTAS
// Cada rota é um "endereço" da API
// O frontend faz pedidos a estes endereços
// ============================================

// --- Verificar se o servidor está vivo ---
app.get('/', (req, res) => {
  res.json({ message: 'Nexus API está online 🔥', version: '1.0.0' });
});

// --- UTILIZADORES ---
const userRoutes    = require('./routes/users');
app.use('/api/users', userRoutes);
// Suspender conta (só a equipe, migração 034).
app.use('/api/users/admin/suspensions', require('./routes/suspensions'));
// Decisões sobre a própria conta e resultado das próprias denúncias (036).
app.use('/api/users/me', require('./routes/decisions'));
// POST /api/users/register  → criar conta
// POST /api/users/login     → entrar

// --- RECUPERAÇÃO DE SENHA (preparada, sem publicar) ---
// A chave é baixada em Ajustes e usada na tela de entrar.
// Sem e-mail, sem pacote novo e sem migração nova.
const recoveryRoutes = require('./routes/recovery');
app.use('/api/users', recoveryRoutes);
// POST /api/users/recovery-key → baixar a chave (com sessão)
// POST /api/users/recover      → trocar a senha com a chave

// --- CONFIRMAR E-MAIL (senha por e-mail, PR 2; precisa da 028 e de RESEND_API_KEY) ---
const emailVerificationRoutes = require('./routes/email-verification');
app.use('/api/users', emailVerificationRoutes);
// POST /api/users/email/verify-request → enviar o link (com sessão)
// POST /api/users/email/verify         → confirmar com o token do link

// --- ESQUECI A SENHA (senha por e-mail, PR 3; só e-mail confirmado) ---
const passwordResetRoutes = require('./routes/password-reset');
app.use('/api/users', passwordResetRoutes);
// POST /api/users/forgot-password → pedir o link (resposta sempre igual)
// POST /api/users/reset-password  → trocar a senha com o token do link

// --- MISSÕES ---
const missionRoutes = require('./routes/missions');
app.use('/api/missions', missionRoutes);
// POST   /api/missions          → criar missão
// GET    /api/missions/:id      → ver missão
// GET    /api/missions/match    → encontrar match
// PATCH  /api/missions/:id      → atualizar estado

// --- CHECK-INS ---
const checkinRoutes = require('./routes/checkins');
app.use('/api/checkins', checkinRoutes);
// POST /api/checkins            → registar check-in do dia
// GET  /api/checkins/:missionId → ver todos os check-ins de uma missão

// --- MENSAGENS ---
const messageRoutes = require('./routes/messages');
app.use('/api/messages', messageRoutes);

// --- PORTA ABERTA ---
const portaRoutes = require('./routes/porta-aberta');
app.use('/api/porta-aberta', portaRoutes);

// --- COMUNIDADES ---
const communityRoutes = require('./routes/communities');
app.use('/api/communities', communityRoutes);

// Denunciar maratona, comunidade e pessoa, e a fila da equipe (migração 035).
app.use('/api/content-reports', require('./routes/content-reports'));

// --- NOTIFICAÇÕES ---
const { router: notifRoutes } = require('./routes/notifications');
app.use('/api/notifications', notifRoutes);

// --- VÉRTICE ---
const verticeRoutes = require('./routes/vertice');
app.use('/api/vertice', verticeRoutes);

// --- ASSISTENTE IA ---
// Grande Irmão do Duo (07/12, migração 023): antes do /api/assistant.
const assistantDuoRoutes = require('./routes/assistant-duo');
app.use('/api/assistant/duo', assistantDuoRoutes);
const assistantRoutes = require('./routes/assistant');
app.use('/api/assistant', assistantRoutes);

// --- INSIGHTS ---
const insightsRoutes = require('./routes/insights');
app.use('/api/insights', insightsRoutes);

// --- OPINIOES (Parte 8) ---
const feedbackRoutes = require('./routes/feedback');
app.use('/api/feedback', feedbackRoutes);

// --- MOEDAS (migrações 030 e 031) --- fora do portão 18+ da Comunidade
const coinRoutes = require('./routes/coins');
app.use('/api/coins', coinRoutes);
// GET  /api/coins         → saldo, formas, itens do cantinho e o que está em uso
// GET  /api/coins/ledger  → histórico (Meus dados)
// POST /api/coins/buy     → trocar moedas por uma forma ou um item
// POST /api/coins/use     → usar uma forma já trocada (ou a padrão); pôr ou tirar um item

// --- MISSÕES DAS COMUNIDADES ---
const inviteRoutes = require('./routes/invites');
app.use('/api/invites', inviteRoutes);
// POST   /api/invites           → criar convite (Duo ou Rival) por link
// DELETE /api/invites/:id       → cancelar convite
// POST   /api/invites/preview   → ver o convite (token no corpo)
// POST   /api/invites/accept    → aceitar o convite (token no corpo)

const communityMissionRoutes = require('./routes/community-missions');
app.use('/api/community-missions', communityMissionRoutes);
// POST /api/messages            → enviar mensagem
// GET  /api/messages/:missionId → ver conversa

// ============================================
// TRATAMENTO DE ERROS
// Se algo correr mal, devolve uma mensagem clara
// ============================================
app.use(errorHandler);

// ============================================
// INICIAR O SERVIDOR
// ============================================
if (require.main === module) {
  const { closeDb } = require('./lib/db');
  const { stopReminderScheduler } = require('./routes/notifications');
  const { createShutdown } = require('./lib/shutdown');
  const { installUnhandledRejectionHandler } = require('./lib/unhandled-rejection');

  const server = app.listen(PORT, () => {
    console.log(`🔥 Nexus API a correr em http://localhost:${PORT}`);
  });

  const shutdown = createShutdown({ server, closeDb, stopTimers: stopReminderScheduler });
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  // Promessa rejeitada sem catch: registra só o código ou o nome do erro
  // (nunca texto de pessoa) e encerra de forma ordenada, com saída 1, para o
  // provedor reiniciar. Sem processo vivo em estado incerto.
  installUnhandledRejectionHandler({ shutdown });
}

module.exports = app;
