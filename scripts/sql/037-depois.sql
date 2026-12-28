-- Só leitura. Rodar depois da 037 e dos dois papéis. Esperado: migracao 1,
-- provas 0, contagens iguais às de antes; nexus_app grava t, apaga t, le_tudo f,
-- le_codigo f, le_prazo t, muda f; nexus_backup só le_tudo, le_codigo e le_prazo;
-- gatilho 1; e a última linha começa com «ok». Se disser ERRO, pare.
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
SELECT count(*) AS gatilho FROM pg_trigger
WHERE tgrelid = 'public.acceptance_proofs'::regclass AND tgname = 'acceptance_proofs_keep_until_due' AND tgenabled = 'O';
SELECT CASE
  WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN 'ERRO: o papel nexus_app não existe neste banco.'
  WHEN EXISTS (
    SELECT 1 FROM pg_roles r, information_schema.columns c
    WHERE r.rolname = 'nexus_app' AND c.table_schema = 'public' AND c.table_name = 'acceptance_proofs' AND c.column_name <> 'apagar_em'
      AND has_column_privilege(r.oid, 'public.acceptance_proofs', c.column_name, 'SELECT')
  ) THEN 'ERRO: o app consegue ler as provas. Rode o papel-do-app.sql desta versão e confira de novo.'
  ELSE 'ok: o app não lê as provas.'
END AS leitura_do_app;
