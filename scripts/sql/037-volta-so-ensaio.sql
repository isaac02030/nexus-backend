-- SÓ NO ENSAIO. Em produção, volte o servidor e mantenha a tabela: apagar perde
-- as provas, sem recuperação.
BEGIN;
SET LOCAL lock_timeout = '3s';
DROP TABLE IF EXISTS acceptance_proofs;
DROP FUNCTION IF EXISTS keep_acceptance_proof_until_due();
DELETE FROM schema_migrations WHERE version = '037_acceptance_proofs';
COMMIT;
