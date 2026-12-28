-- Só leitura. Rodar antes da 036, com o usuário das migrações.
SELECT current_database();
SELECT version FROM schema_migrations WHERE version >= '031' ORDER BY 1;
SELECT to_regclass('public.moderation_decisions') AS decisoes, to_regclass('public.report_outcomes') AS resultados;
SELECT (SELECT count(*) FROM users) AS contas, (SELECT count(*) FROM missions) AS missoes, (SELECT count(*) FROM checkins) AS registros,
       (SELECT count(*) FROM community_posts) AS posts, (SELECT count(*) FROM community_comments) AS comentarios;
