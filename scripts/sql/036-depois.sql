-- Só leitura. Rodar depois da 036 e dos dois papéis. Esperado: migracao 1,
-- decisoes 0, resultados 0, gatilho 1, as contagens iguais às de antes, o app
-- lê e grava, o backup só lê.
SELECT count(*) AS migracao FROM schema_migrations WHERE version = '036_moderation_decisions';
SELECT (SELECT count(*) FROM moderation_decisions) AS decisoes, (SELECT count(*) FROM report_outcomes) AS resultados;
SELECT count(*) AS gatilho FROM pg_trigger WHERE tgrelid = 'public.users'::regclass AND tgname = 'users_delete_moderation_rows';
SELECT (SELECT count(*) FROM users) AS contas, (SELECT count(*) FROM missions) AS missoes, (SELECT count(*) FROM checkins) AS registros,
       (SELECT count(*) FROM community_posts) AS posts, (SELECT count(*) FROM community_comments) AS comentarios;
SELECT r.rolname AS papel, t.tabela,
       has_table_privilege(r.oid, t.tabela, 'SELECT') AS le,
       has_table_privilege(r.oid, t.tabela, 'INSERT') AS grava,
       has_table_privilege(r.oid, t.tabela, 'DELETE') AS apaga
FROM pg_roles r CROSS JOIN (VALUES ('public.moderation_decisions'), ('public.report_outcomes')) AS t(tabela)
WHERE r.rolname IN ('nexus_app', 'nexus_backup') ORDER BY 1, 2;
