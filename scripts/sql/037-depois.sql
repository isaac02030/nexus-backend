-- Só leitura. Rodar depois da 037 e dos dois papéis. Esperado: migracao 1,
-- provas 0, contagens iguais às de antes; nexus_app grava t, apaga t, le_tudo f,
-- le_codigo f, le_prazo t, muda f; nexus_backup só le_tudo, le_codigo e le_prazo.
SELECT count(*) AS migracao FROM schema_migrations WHERE version = '037_acceptance_proofs';
SELECT count(*) AS provas FROM acceptance_proofs;
SELECT (SELECT count(*) FROM users) AS contas, (SELECT count(*) FROM users WHERE terms_accepted_at IS NOT NULL) AS com_aceite;
SELECT rolname AS papel,
       has_table_privilege(oid, 'public.acceptance_proofs', 'INSERT') AS grava,
       has_table_privilege(oid, 'public.acceptance_proofs', 'DELETE') AS apaga,
       has_table_privilege(oid, 'public.acceptance_proofs', 'SELECT') AS le_tudo,
       has_column_privilege(oid, 'public.acceptance_proofs', 'email_code', 'SELECT') AS le_codigo,
       has_column_privilege(oid, 'public.acceptance_proofs', 'apagar_em', 'SELECT') AS le_prazo,
       has_any_column_privilege(oid, 'public.acceptance_proofs', 'UPDATE') AS muda
FROM pg_roles WHERE rolname IN ('nexus_app', 'nexus_backup') ORDER BY 1;
