-- Memória temporária do assistente da missão Solo (decisão de 28/11).
-- Só acrescenta uma tabela nova, vazia. Nenhuma linha existente muda.
-- Safe to run more than once: no DROP, no UPDATE, no DELETE.
-- NÃO APLICAR sem o sim do dono do projeto; backup antes.
--
-- O assistente guarda um resumo curto (no máximo 400 caracteres) do que a
-- pessoa já conversou e das notas do check-in daquela missão. Serve para ele
-- acompanhar os 30 dias e responder no dia 17 sobre o que foi dito no dia 2.
-- O resumo é uma linha por pessoa e missão: não é histórico de cada troca.
--
-- Antes de virar memória, pergunta, notas e resposta passam pelo filtro de
-- crise. Texto de crise nunca é guardado. Com alerta, nada é salvo.
--
-- Prazo: até o fim da missão (ends_at) ou 30 dias, o que vier primeiro. A
-- aplicação apaga linhas vencidas antes de cada leitura; a exclusão da conta
-- apaga todas (lib/account-deletion.js, ON DELETE CASCADE como segunda trava).
--
-- O limite de 4 respostas por dia continua em memória do processo, sem banco.
--
-- Para voltar atrás (perde só a memória do assistente):
--   DROP TABLE IF EXISTS assistant_contexts;
--   DELETE FROM schema_migrations WHERE version = '019_assistant_context';

BEGIN;

CREATE TABLE IF NOT EXISTS assistant_contexts (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mission_id INTEGER NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  summary TEXT NOT NULL CHECK (char_length(summary) <= 400),
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, mission_id)
);

COMMENT ON TABLE assistant_contexts IS
  'Resumo curto da memória do assistente na missão Solo; expira no fim da missão ou em 30 dias.';

CREATE INDEX IF NOT EXISTS idx_assistant_contexts_user ON assistant_contexts(user_id);
CREATE INDEX IF NOT EXISTS idx_assistant_contexts_expiry ON assistant_contexts(expires_at);

INSERT INTO schema_migrations (version)
VALUES ('019_assistant_context')
ON CONFLICT (version) DO NOTHING;

COMMIT;
