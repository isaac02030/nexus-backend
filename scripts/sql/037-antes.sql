-- Só leitura. Rodar antes da 037, com o usuário das migrações.
SELECT current_database();
SELECT version FROM schema_migrations WHERE version >= '031' ORDER BY 1;
SELECT to_regclass('public.acceptance_proofs') AS provas;
SELECT (SELECT count(*) FROM users) AS contas, (SELECT count(*) FROM users WHERE terms_accepted_at IS NOT NULL) AS com_aceite;
