-- Só leitura. Rodar antes da 038, com o usuário das migrações. Esperado: a 036
-- na lista e tem_coluna 0. Guarde o número de decisões para comparar depois.
SELECT current_database();
SELECT version FROM schema_migrations WHERE version >= '031' ORDER BY 1;
SELECT count(*) AS tem_coluna FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'moderation_decisions' AND column_name = 'notified_at';
SELECT (SELECT count(*) FROM users) AS contas, (SELECT count(*) FROM moderation_decisions) AS decisoes;
