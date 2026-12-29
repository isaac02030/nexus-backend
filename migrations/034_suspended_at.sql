-- Suspender conta (plano de moderação, parte 4).
-- Só acrescenta uma coluna vazia. Nenhuma linha muda nem sai.
-- NÃO APLICAR sem o sim final do dono do projeto; backup e ensaio antes.
-- Depois de aplicar, reaplicar scripts/sql/papel-do-app.sql (nenhuma tabela
-- nova; é a regra depois de toda migração).
--
-- users.suspended_at: quando a equipe suspendeu a conta. NULL = não suspensa.
--   Sem motivo e sem quem denunciou. Reverter volta a NULL. Sai com a conta.
--
-- A 033 está reservada para outra mudança; esta não depende dela.
-- Ordem segura: esta migração, depois o servidor. O servidor também funciona
-- sem ela: ninguém está suspenso, e as rotas da equipe respondem 503.
--
-- Pode rodar de novo sem problema.
--
-- Para voltar atrás, volte primeiro o servidor e mantenha a coluna. Apagar a
-- coluna perde a lista de contas suspensas:
--   BEGIN;
--   SET LOCAL lock_timeout = '3s';
--   ALTER TABLE users DROP COLUMN IF EXISTS suspended_at;
--   DELETE FROM schema_migrations WHERE version = '034_suspended_at';
--   COMMIT;

BEGIN;

SET LOCAL lock_timeout = '3s';

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;

COMMENT ON COLUMN users.suspended_at IS
  'Quando a equipe suspendeu a conta; NULL = não suspensa. Reverter = NULL.';

INSERT INTO schema_migrations (version)
VALUES ('034_suspended_at')
ON CONFLICT (version) DO NOTHING;

COMMIT;
