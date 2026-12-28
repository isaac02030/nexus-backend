-- SÓ NO ENSAIO. Em produção, volte o servidor e mantenha as tabelas: apagar
-- perde os motivos já dados às pessoas.
BEGIN;
SET LOCAL lock_timeout = '3s';
DROP TRIGGER IF EXISTS users_delete_moderation_rows ON users;
DROP FUNCTION IF EXISTS delete_moderation_rows_with_user();
DROP TABLE IF EXISTS report_outcomes;
DROP TABLE IF EXISTS moderation_decisions;
DELETE FROM schema_migrations WHERE version = '036_moderation_decisions';
COMMIT;
