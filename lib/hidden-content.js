// ============================================
// NEXUS — Comunidade ou maratona escondida (migração 035)
//
// Escondida: some das listas e das sugestões, o link responde «não encontrada»
// e não entra gente nova. Quem já está dentro (membro, participante ou quem
// criou) continua vendo, com hidden: true e uma frase: senão a pessoa perderia
// o caminho até o registro da própria maratona. Posts, comentários e maratonas
// novas ficam pausados; ler, registrar o dia e sair continuam. Nada é apagado.
//
// hidden_at é lida por to_jsonb: sem a 035, nada está escondido e nada quebra.
// ============================================
const { db } = require('./db');
const { ADMIN_USER_ID } = require('./admin');
const { checkCommunityText, crisisResponseFields } = require('./eating-filter');
const { tooLongToFilter } = require('./note-limit');

// PROPOSTAS de texto, para o sim do dono do projeto.
const HIDDEN_COMMUNITY_MESSAGE = 'Esta comunidade está escondida e não aceita gente nova enquanto a equipe do Nexus confere. Quem já participa continua.';
const HIDDEN_COMMUNITY_PAUSED_MESSAGE = 'Esta comunidade está em conferência pela equipe do Nexus. Por enquanto, não dá para publicar, comentar nem criar maratona. Você continua podendo ler, registrar o dia e sair.';
const HIDDEN_MARATHON_MESSAGE = 'Esta maratona está escondida e não aceita gente nova enquanto a equipe do Nexus confere. Quem já entrou continua registrando o dia.';
const COMMUNITY_NOT_FOUND_MESSAGE = 'Comunidade não encontrada.';
const CRISIS_MESSAGE = 'Nada foi enviado. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.';

const hiddenSql = (alias) => `((to_jsonb(${alias}) ->> 'hidden_at') IS NOT NULL)`;

// Do Nexus: as comunidades da casa e o que a conta da equipe criou. Quem criou
// e apagou a conta deixa created_by vazio: isso não é do Nexus.
function isOfficial(row) {
  return row.is_default === true || Number(row.created_by) === ADMIN_USER_ID;
}

const pausedBody = () => ({ error: HIDDEN_COMMUNITY_PAUSED_MESSAGE, code: 'community_hidden' });

// O que sai para o site: sem o número de quem criou nem a data de esconder.
function publicCommunity(row, userId) {
  const { created_by: createdBy, hidden_at: hiddenAt, restored_at: _, ...rest } = row;
  const mine = createdBy != null && Number(createdBy) === Number(userId);
  return {
    ...rest,
    can_report: !mine && !isOfficial(row),
    ...(hiddenAt ? { hidden: true, hidden_message: HIDDEN_COMMUNITY_MESSAGE } : {})
  };
}

// router.param('slug'): vale para TODA rota com /:slug, então rota nova já
// nasce fechada. Texto com sinal de crise recebe a ajuda antes do 404 (a porta
// 18+ já pausou os avisos). Erro de banco: 500, nunca aberto.
async function hiddenCommunityGate(req, res, next, slug) {
  try {
    const result = await db.query(
      `SELECT ${hiddenSql('c')}
              AND c.created_by IS DISTINCT FROM $2
              AND NOT EXISTS (
                SELECT 1 FROM community_members m WHERE m.community_id = c.id AND m.user_id = $2
              ) AS closed
       FROM communities c WHERE c.slug = $1`,
      [slug, req.user.userId]
    );
    if (result.rows[0]?.closed !== true) return next();
    for (const text of Object.values(req.body || {})) {
      const check = typeof text === 'string' && !tooLongToFilter(text) ? checkCommunityText(text) : null;
      if (check && check.level !== 'aviso') {
        return res.status(200).json({ saved: false, ...crisisResponseFields(check), message: CRISIS_MESSAGE });
      }
    }
    return res.status(404).json({ error: COMMUNITY_NOT_FOUND_MESSAGE });
  } catch (err) {
    return res.status(500).json({ error: 'Não deu para abrir a comunidade agora. Tente de novo daqui a pouco.' });
  }
}

module.exports = {
  HIDDEN_COMMUNITY_MESSAGE, HIDDEN_COMMUNITY_PAUSED_MESSAGE, HIDDEN_MARATHON_MESSAGE,
  hiddenSql, isOfficial, publicCommunity, pausedBody, hiddenCommunityGate
};
