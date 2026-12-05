-- Contexto da missão (decisão de 01/12, o papel do Grande Irmão).
-- Só acrescenta: uma coluna nova, vazia (NULL). Nenhuma linha existente muda.
-- Safe to run more than once: no DROP, no UPDATE, no DELETE.
-- NÃO APLICAR sem o sim do dono do projeto; backup antes.
--
-- missions.context: «conte em duas linhas o que é e onde você está», escrito
-- pela pessoa (até 280 caracteres), opcional e editável. Entra no prompt do
-- Grande Irmão. Passa pelo filtro de crise antes de gravar (com alerta, nada
-- é gravado). É texto da pessoa: na exclusão de conta sai com a missão ou vira
-- NULL quando a missão passa ao parceiro do Duo.
--
-- Para voltar atrás (perde só o contexto escrito):
--   ALTER TABLE missions DROP COLUMN IF EXISTS context;
--   DELETE FROM schema_migrations WHERE version = '021_mission_context';

BEGIN;

ALTER TABLE missions
  ADD COLUMN IF NOT EXISTS context VARCHAR(280);

COMMENT ON COLUMN missions.context IS 'Contexto da missão escrito pela pessoa (até 280), para o Grande Irmão.';

INSERT INTO schema_migrations (version)
VALUES ('021_mission_context')
ON CONFLICT (version) DO NOTHING;

COMMIT;
