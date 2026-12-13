-- Opiniões de quem usa o Nexus (Parte 8, 13/12).
-- Só acrescenta uma tabela nova, vazia. Nenhuma linha existente muda.
-- NÃO APLICAR sem o sim final do dono do projeto; backup e ensaio antes.
--
-- feedback: uma opinião enviada pela pessoa.
--   user_id sai junto com a conta (ON DELETE CASCADE).
--   kind: sugestao, problema ou elogio (ou NULL, quando ela não escolheu).
--   texto: até 1000 letras, sempre texto puro (nunca HTML).
--   created_at: quando chegou; a rotina apaga o que passar de 180 dias.
--
-- Para voltar atrás (perde as opiniões):
--   DROP TABLE IF EXISTS feedback;
--   DELETE FROM schema_migrations WHERE version = '024_feedback';

BEGIN;

SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS feedback (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind VARCHAR(16),
  texto VARCHAR(1000) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT feedback_kind_valido CHECK (kind IS NULL OR kind IN ('sugestao', 'problema', 'elogio'))
);

COMMENT ON TABLE feedback IS
  'Opiniões enviadas pelas pessoas. Lidas só pela equipe; apagadas depois de 180 dias ou com a conta.';

CREATE INDEX IF NOT EXISTS idx_feedback_created_at
  ON feedback (created_at);

INSERT INTO schema_migrations (version)
VALUES ('024_feedback')
ON CONFLICT (version) DO NOTHING;

COMMIT;
