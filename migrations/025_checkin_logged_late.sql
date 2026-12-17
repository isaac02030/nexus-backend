-- Registrar ontem (Parte 3, 17/12): marca o check-in tardio.
-- Só acrescenta uma coluna, com o molde da 003 e da 024. Nenhuma linha muda:
-- as antigas ficam FALSE. NÃO APLICAR sem o sim final do dono do projeto;
-- backup e ensaio antes.
--
-- logged_late: TRUE quando o dia foi registrado depois, na janela de ontem
-- (até as 12h do dia seguinte). Guarda a hora real em created_at; as telas
-- mostram só «registrado depois», nunca a hora.
--
-- Para voltar atrás (perde só a marca; deixar a coluna sem uso também serve):
--   ALTER TABLE checkins DROP COLUMN IF EXISTS logged_late;
--   DELETE FROM schema_migrations WHERE version = '025_checkin_logged_late';

BEGIN;

SET LOCAL lock_timeout = '3s';

ALTER TABLE checkins
  ADD COLUMN IF NOT EXISTS logged_late BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN checkins.logged_late IS
  'TRUE quando o dia foi registrado depois (janela de ontem). Só a marca; a hora real fica em created_at e não sai nas APIs do Duo/Rival.';

INSERT INTO schema_migrations (version)
VALUES ('025_checkin_logged_late')
ON CONFLICT (version) DO NOTHING;

COMMIT;
