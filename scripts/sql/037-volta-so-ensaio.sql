-- SÓ NO ENSAIO. Em produção, volte o servidor e mantenha a tabela: apagar perde
-- as provas, sem recuperação.
BEGIN;
SET LOCAL lock_timeout = '3s';
DROP TABLE IF EXISTS acceptance_proofs;
DELETE FROM schema_migrations WHERE version = '037_acceptance_proofs';
COMMIT;
