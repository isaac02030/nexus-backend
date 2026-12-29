-- Só leitura. Rodar logo depois da 038, antes de subir o servidor novo.
-- Esperado: migracao 1; contas e decisoes iguais às de antes; falta_avisar 0 (a
-- não ser que a equipe tenha decidido algo neste meio-tempo); padrao vazio;
-- nexus_app le t e muda t; nexus_backup le t e muda f.
SELECT count(*) AS migracao FROM schema_migrations WHERE version = '038_decision_notified_at';
SELECT (SELECT count(*) FROM users) AS contas, count(*) AS decisoes,
       count(*) FILTER (WHERE notified_at IS NULL) AS falta_avisar
FROM moderation_decisions;
SELECT column_default AS padrao FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'moderation_decisions' AND column_name = 'notified_at';
SELECT rolname AS papel,
       has_column_privilege(oid, 'public.moderation_decisions', 'notified_at', 'SELECT') AS le,
       has_column_privilege(oid, 'public.moderation_decisions', 'notified_at', 'UPDATE') AS muda
FROM pg_roles WHERE rolname IN ('nexus_app', 'nexus_backup') ORDER BY 1;
