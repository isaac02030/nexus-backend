-- Pausa dos avisos por 24 h (N1 PR 2, 21/12).
-- Só acrescenta uma coluna vazia, com o molde da 024 a 026. Nenhuma linha muda.
-- NÃO APLICAR sem o sim final do dono do projeto; backup e ensaio antes.
--
-- users.reminders_paused_until: até quando os avisos ficam calados.
--   NULL = sem pausa. Preenchida = pausa (24 h depois de uma crise ou do
--   botão «pausar todos os avisos por 24h»). Nenhum motivo é guardado. Passou a hora, volta
--   sozinha (o sweep só compara com agora).
--
-- Para voltar atrás (perde só a pausa em curso):
--   ALTER TABLE users DROP COLUMN IF EXISTS reminders_paused_until;
--   DELETE FROM schema_migrations WHERE version = '027_reminder_pause';

BEGIN;

SET LOCAL lock_timeout = '3s';

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS reminders_paused_until TIMESTAMPTZ;

COMMENT ON COLUMN users.reminders_paused_until IS
  'Até quando os avisos ficam calados (24 h). NULL = sem pausa. Nenhum motivo é guardado.';

INSERT INTO schema_migrations (version)
VALUES ('027_reminder_pause')
ON CONFLICT (version) DO NOTHING;

COMMIT;
