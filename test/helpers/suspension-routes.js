// Toda rota que não é GET, com o que acontece quando a conta está suspensa.
// Rota nova em qualquer arquivo: escolha uma das listas, senão
// test/suspension-routes.test.js falha.

// Os outros veem: 403 sempre. O valor é o corpo de um pedido válido.
const P = 999999; // post, comentário e maratona de outra pessoa (trocado no teste)
const BLOCKED = {
  'POST /api/communities/:slug/posts': { content: 'Um post novo' },
  'POST /api/communities/:slug/posts/:postId/comments': { content: 'Um comentário novo' },
  'POST /api/communities/:slug/posts/:postId/support': {},
  'POST /api/communities/:slug/posts/:postId/comments/:commentId/support': {},
  'POST /api/communities/:slug/join': {},
  'POST /api/communities/': { name: 'Turma nova', area: 'mente' },
  'POST /api/community-missions/:slug': { title: 'Maratona nova', description: 'Ler uma página', duration_days: 5 },
  'POST /api/community-missions/:slug/:missionId/join': {},
  'POST /api/messages/': { mission_id: P, content: 'Oi, tudo bem?' },
  'POST /api/invites/': { mission_id: P, kind: 'duo' },
  'POST /api/invites/accept': { token: 'A'.repeat(43) },
  'POST /api/missions/:id/match': {},
  'POST /api/assistant/duo/:missionId/ask': { question: 'Como começar hoje?' },
  'POST /api/porta-aberta/': { mission_id: P, contact: 'um contato' },
  'PUT /api/users/profile': { username: 'nome_novo' },
  'PUT /api/users/me/avatar': { avatar: 'gato' }
};

// 403 só quando há outra pessoa na missão; sozinha, continua.
const BLOCKED_IN_PAIR = {
  'POST /api/missions/:id/direction': { direction: 'menos', daily_minimum: 'Só um café' },
  'POST /api/missions/:id/weekdays': { mission_weekdays: [1, 2, 3, 4, 5] }
};

// Continua: só a própria pessoa vê, ou é saída, proteção ou ajuda.
const ALLOWED = [
  // registro do dia e missão própria
  'POST /api/checkins/', 'POST /api/missions/', 'PATCH /api/missions/:id/context', 'PATCH /api/missions/:id/commitment-window',
  'POST /api/community-missions/:slug/:missionId/checkin', // só soma no total do grupo, sem nome nem texto
  'POST /api/assistant/mission', 'POST /api/coins/buy', 'POST /api/coins/use',
  // sair e desfazer
  'DELETE /api/missions/:id/waiting', 'POST /api/missions/:id/abandon', 'POST /api/missions/:id/continue-solo',
  'DELETE /api/communities/:slug/members/me', 'DELETE /api/communities/:slug/posts/:postId/support',
  'DELETE /api/communities/:slug/posts/:postId/comments/:commentId/support',
  'DELETE /api/invites/:inviteId', 'POST /api/invites/preview',
  // bloquear, desbloquear e denunciar
  'POST /api/communities/:slug/posts/:postId/report', 'POST /api/communities/:slug/posts/:postId/comments/:commentId/report',
  'POST /api/communities/:slug/posts/:postId/block', 'POST /api/communities/:slug/posts/:postId/comments/:commentId/block',
  'POST /api/messages/:missionId/block', 'POST /api/messages/:messageId/report', 'DELETE /api/users/me/blocks/:blockId',
  'POST /api/content-reports/', 'POST /api/content-reports/block',
  // conta, avisos e consentimentos
  'POST /api/users/register', 'POST /api/users/login', 'DELETE /api/users/me', 'PUT /api/users/me/reminder',
  'POST /api/users/me/reminders/pause', 'DELETE /api/users/me/reminders/pause', 'POST /api/users/me/legal-acceptance',
  'PUT /api/users/me/notification-preferences', 'POST /api/users/me/note-consent', 'DELETE /api/users/me/note-consent',
  'POST /api/users/me/health-consent', 'DELETE /api/users/me/health-consent',
  'POST /api/users/recovery-key', 'POST /api/users/recover', 'POST /api/users/email/verify-request', 'POST /api/users/email/verify',
  'POST /api/users/forgot-password', 'POST /api/users/reset-password',
  'POST /api/notifications/subscribe', 'DELETE /api/notifications/subscribe',
  'POST /api/assistant/duo/:missionId/consent', 'DELETE /api/assistant/duo/:missionId/consent', // só o próprio aceite
  // só a equipe lê
  'POST /api/feedback/', 'POST /api/feedback/ai-report',
  // desligadas (410) e serviço interno
  'POST /api/notifications/checkin', 'POST /api/notifications/message', 'POST /api/vertice/notify-all',
  // da equipe (a conta da equipe não pode ser suspensa)
  'POST /api/communities/admin/posts/:postId/restore', 'DELETE /api/communities/admin/posts/:postId',
  'POST /api/communities/admin/comments/:commentId/restore', 'DELETE /api/communities/admin/comments/:commentId',
  'POST /api/messages/admin/reports/:id/dismiss', 'POST /api/messages/admin/reports/:id/delete-message',
  'DELETE /api/feedback/admin/:id', 'POST /api/content-reports/admin/:kind/:id/:action',
  'POST /api/users/admin/suspensions/', 'DELETE /api/users/admin/suspensions/:reference'
];

// Lê as rotas do próprio app (Express 4), com o prefixo de cada arquivo.
function writeRoutes(app) {
  const found = [];
  const walk = (stack, prefix) => {
    for (const layer of stack) {
      if (layer.route) {
        for (const method of Object.keys(layer.route.methods)) {
          if (!['get', 'head'].includes(method)) found.push(`${method.toUpperCase()} ${prefix}${layer.route.path}`);
        }
      } else if (layer.handle && layer.handle.stack) {
        const m = /^\^((?:\\\/[\w-]+)*)\\\/\?/.exec(layer.regexp.source);
        if (!m) throw new Error(`Prefixo não reconhecido: ${layer.regexp.source}`);
        walk(layer.handle.stack, prefix + m[1].replace(/\\\//g, '/'));
      }
    }
  };
  walk(app._router.stack, '');
  return found;
}

module.exports = { BLOCKED, BLOCKED_IN_PAIR, ALLOWED, writeRoutes };
