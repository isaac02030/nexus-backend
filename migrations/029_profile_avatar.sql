-- Desenho do perfil (moedas e perfil, PR A; decisão de 22/12).
-- Só acrescenta uma coluna vazia, com o molde da 024 a 028. Nenhuma linha muda.
-- NÃO APLICAR sem o sim final do dono do projeto; backup e ensaio antes.
--
-- users.avatar_key: o desenho escolhido. Só uma das 8 chaves fixas ou
--   NULL (sem desenho: o site mostra a inicial). Nunca URL nem foto.
--   Sai com a conta (é coluna de users).
--
-- Para voltar atrás (perde só os desenhos escolhidos):
--   ALTER TABLE users DROP COLUMN IF EXISTS avatar_key;
--   DELETE FROM schema_migrations WHERE version = '029_profile_avatar';

BEGIN;

SET LOCAL lock_timeout = '3s';

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS avatar_key TEXT
    CONSTRAINT users_avatar_key_check CHECK (
      avatar_key IN ('gato', 'barco', 'xicara', 'bicicleta', 'regador', 'pipa', 'cacto', 'peixe')
    );

COMMENT ON COLUMN users.avatar_key IS
  'Desenho do perfil: uma das 8 chaves fixas ou NULL. Nunca URL.';

INSERT INTO schema_migrations (version)
VALUES ('029_profile_avatar')
ON CONFLICT (version) DO NOTHING;

COMMIT;
