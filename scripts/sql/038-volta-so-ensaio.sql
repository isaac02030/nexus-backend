-- SÓ NO ENSAIO. Em produção, volte o servidor e mantenha a coluna: apagar perde
-- quem já foi avisado.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE moderation_decisions DROP COLUMN IF EXISTS notified_at;
DELETE FROM schema_migrations WHERE version = '038_decision_notified_at';
COMMIT;
