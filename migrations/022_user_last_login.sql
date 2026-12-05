-- Hora do último login (decisão de 05/12, painel «Pulso do Nexus»).
-- Só acrescenta: uma coluna nova, vazia (NULL). Nenhuma linha existente muda:
-- quem já tem conta fica com NULL até o próximo login. Por isso o número
-- «entrou e não continuou» só vale daqui para a frente.
-- Safe to run more than once: no DROP, no UPDATE, no DELETE.
-- NÃO APLICAR sem o sim do dono do projeto; backup antes.
--
-- users.last_login_at: a hora em que o servidor aceitou o último login (senha
-- certa) ou o cadastro. Só a hora: sem IP, aparelho ou local. Não vai nas
-- respostas da API; só entra em contagens do painel do admin
-- (GET /api/insights/overview). Sai junto com a conta na exclusão (é coluna
-- da própria linha da pessoa).
--
-- O painel funciona antes desta migração (lê a coluna via to_jsonb e conta 0),
-- e o login também (se a coluna não existe, a gravação falha em silêncio).
--
-- Para voltar atrás (perde só a hora do login):
--   ALTER TABLE users DROP COLUMN IF EXISTS last_login_at;
--   DELETE FROM schema_migrations WHERE version = '022_user_last_login';

BEGIN;

-- A migração já roda numa transação (BEGIN/COMMIT). SET LOCAL vale só nela.
SET LOCAL lock_timeout = '3s';

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;

COMMENT ON COLUMN users.last_login_at IS
  'Hora do último login ou cadastro. NULL = ainda não entrou desde a migração 022. Só vai a contagens do painel do admin.';

INSERT INTO schema_migrations (version)
VALUES ('022_user_last_login')
ON CONFLICT (version) DO NOTHING;

COMMIT;
