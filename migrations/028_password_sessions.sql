-- Senha e sessões (senha por e-mail, PR 1 de 4; reunião 14, 22/12).
-- Só acrescenta duas colunas vazias, com o molde da 024 a 027. Nenhuma linha muda.
-- NÃO APLICAR sem o sim final do dono do projeto; backup e ensaio antes.
--
-- users.email_verified_at: quando o e-mail do cadastro foi confirmado.
--   NULL = não confirmado (todas as contas, hoje). Usada só no PR 2
--   (confirmar e-mail); o «esqueci a senha» por e-mail só vale com ela preenchida.
-- users.password_changed_at: hora da última troca de senha.
--   NULL = nunca trocada. Preenchida: o login (middleware/auth.js) recusa
--   sessão emitida antes dessa hora.
--
-- Para voltar atrás (as sessões antigas voltam a valer até vencer, em 30 dias):
--   ALTER TABLE users DROP COLUMN IF EXISTS password_changed_at;
--   ALTER TABLE users DROP COLUMN IF EXISTS email_verified_at;
--   DELETE FROM schema_migrations WHERE version = '028_password_sessions';

BEGIN;

SET LOCAL lock_timeout = '3s';

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;

COMMENT ON COLUMN users.email_verified_at IS
  'Quando o e-mail do cadastro foi confirmado. NULL = não confirmado.';
COMMENT ON COLUMN users.password_changed_at IS
  'Última troca de senha. Sessões emitidas antes dela são recusadas. NULL = nunca trocada.';

INSERT INTO schema_migrations (version)
VALUES ('028_password_sessions')
ON CONFLICT (version) DO NOTHING;

COMMIT;
