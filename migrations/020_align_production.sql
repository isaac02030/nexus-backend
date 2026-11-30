-- Alinhar o banco de produção (antigo) com o que as migrações 001–019 criam
-- num banco novo (decisão do dono do projeto de 30/11, «alinhamento do
-- banco»). Base: a leitura do catálogo de produção de 30/11 (privada, no
-- conselho) comparada com um banco novo montado pelas migrações.
--
-- SÓ ACRESCENTA. Nada de DROP COLUMN, DROP TABLE ou DELETE. As colunas antigas
-- (joined_at, min_rank, likes) ficam. Os únicos UPDATE copiam a data antiga
-- (joined_at) para a coluna nova (created_at), só onde ela ainda está vazia.
-- Num banco novo (feito pelas migrações) tudo aqui é no-op.
-- Safe to run more than once.
-- NÃO APLICAR sem o sim do dono do projeto; backup antes.
--
-- O que faz:
-- 1. community_members.created_at (o código do ranking usa; produção só tem
--    joined_at: o GET da comunidade dava 500/42703, bug B3). Copia joined_at.
-- 2. community_mission_participants.created_at, idem (alinhamento).
-- 3. Valores padrão iguais aos das migrações, onde o antigo difere:
--    communities.icon e cover_color sem padrão (o raio vinha daqui);
--    community_missions: mode sem padrão, scope 'mundial',
--    max_participants 100, starts_at NOW(); missions.proof_mode
--    'self_report'. O código sempre manda esses campos ao gravar; isto só
--    evita surpresa.
-- 4. Índices únicos que o código usa em ON CONFLICT, se ainda não existirem
--    com as mesmas colunas: push_subscriptions (user_id, endpoint),
--    notification_log (user_id, mission_id, kind, sent_on) e
--    community_mission_participants (community_mission_id, user_id). Se
--    houver linhas repetidas, a migração PARA com uma mensagem clara (nada é
--    apagado sozinho).
--
-- Fica de fora (de propósito): apertar NOT NULL nas colunas antigas que
-- aceitam NULL (poderia falhar com dados antigos e o código não depende
-- disso), trocar tipos (varchar x text) e mexer nos dados das comunidades
-- antigas (ícone, área).
--
-- Para voltar atrás (as colunas novas e os índices; os padrões antigos):
--   ALTER TABLE community_members DROP COLUMN IF EXISTS created_at;      -- só se veio desta migração
--   ALTER TABLE community_mission_participants DROP COLUMN IF EXISTS created_at;
--   ALTER TABLE communities ALTER COLUMN icon SET DEFAULT '⚡';
--   ALTER TABLE communities ALTER COLUMN cover_color SET DEFAULT '#FF5C00';
--   ALTER TABLE community_missions ALTER COLUMN mode SET DEFAULT 'solo';
--   ALTER TABLE community_missions ALTER COLUMN scope SET DEFAULT 'local';
--   ALTER TABLE community_missions ALTER COLUMN max_participants DROP DEFAULT;
--   ALTER TABLE community_missions ALTER COLUMN starts_at DROP DEFAULT;
--   ALTER TABLE missions ALTER COLUMN proof_mode DROP DEFAULT;
--   DROP INDEX IF EXISTS idx_align_push_subscriptions_user_endpoint;
--   DROP INDEX IF EXISTS idx_align_notification_log_unique;
--   DROP INDEX IF EXISTS idx_align_cm_participants_unique;
--   DELETE FROM schema_migrations WHERE version = '020_align_production';
-- (Num banco novo nada disso foi criado aqui: não rodar a reversão nele.)

BEGIN;

-- 1. community_members.created_at ------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'community_members' AND column_name = 'created_at') THEN
    ALTER TABLE community_members ADD COLUMN created_at TIMESTAMP DEFAULT NOW();
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'community_members' AND column_name = 'joined_at') THEN
      UPDATE community_members SET created_at = joined_at WHERE joined_at IS NOT NULL;
    END IF;
    UPDATE community_members SET created_at = NOW() WHERE created_at IS NULL;
    ALTER TABLE community_members ALTER COLUMN created_at SET NOT NULL;
  END IF;
END $$;

-- 2. community_mission_participants.created_at ------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'community_mission_participants' AND column_name = 'created_at') THEN
    ALTER TABLE community_mission_participants ADD COLUMN created_at TIMESTAMP DEFAULT NOW();
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'community_mission_participants' AND column_name = 'joined_at') THEN
      UPDATE community_mission_participants SET created_at = joined_at WHERE joined_at IS NOT NULL;
    END IF;
    UPDATE community_mission_participants SET created_at = NOW() WHERE created_at IS NULL;
    ALTER TABLE community_mission_participants ALTER COLUMN created_at SET NOT NULL;
  END IF;
END $$;

-- 3. Valores padrão iguais aos das migrações --------------------------------
ALTER TABLE communities ALTER COLUMN icon DROP DEFAULT;
ALTER TABLE communities ALTER COLUMN cover_color DROP DEFAULT;
ALTER TABLE community_missions ALTER COLUMN mode DROP DEFAULT;
ALTER TABLE community_missions ALTER COLUMN scope SET DEFAULT 'mundial';
ALTER TABLE community_missions ALTER COLUMN max_participants SET DEFAULT 100;
ALTER TABLE community_missions ALTER COLUMN starts_at SET DEFAULT NOW();
ALTER TABLE missions ALTER COLUMN proof_mode SET DEFAULT 'self_report';

-- 4. Índices únicos que o código usa em ON CONFLICT -------------------------
-- Cria só se não houver um índice único com EXATAMENTE essas colunas (com
-- qualquer nome). Com linhas repetidas, para com mensagem clara.
DO $$
DECLARE
  spec RECORD;
  has_unique BOOLEAN;
  dupes BIGINT;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('push_subscriptions', ARRAY['user_id', 'endpoint'], 'idx_align_push_subscriptions_user_endpoint'),
      ('notification_log', ARRAY['user_id', 'mission_id', 'kind', 'sent_on'], 'idx_align_notification_log_unique'),
      ('community_mission_participants', ARRAY['community_mission_id', 'user_id'], 'idx_align_cm_participants_unique')
    ) AS t(tbl, cols, idx)
  LOOP
    SELECT EXISTS (
      SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = spec.tbl AND i.indisunique AND i.indpred IS NULL
        AND (SELECT array_agg(a.attname::text ORDER BY a.attname)
             FROM unnest(i.indkey) AS k(attnum)
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum)
          = (SELECT array_agg(x ORDER BY x) FROM unnest(spec.cols) AS x)
    ) INTO has_unique;

    IF NOT has_unique THEN
      EXECUTE format(
        'SELECT COUNT(*) FROM (SELECT 1 FROM %I GROUP BY %s HAVING COUNT(*) > 1) d',
        spec.tbl, (SELECT string_agg(quote_ident(x), ', ') FROM unnest(spec.cols) AS x)
      ) INTO dupes;
      IF dupes > 0 THEN
        RAISE EXCEPTION 'Migração 020 parada: % tem % grupo(s) repetidos em (%). Nada foi mudado. Resolva os repetidos com o dono do projeto antes de aplicar.',
          spec.tbl, dupes, array_to_string(spec.cols, ', ');
      END IF;
      EXECUTE format('CREATE UNIQUE INDEX %I ON %I (%s)', spec.idx, spec.tbl,
        (SELECT string_agg(quote_ident(x), ', ') FROM unnest(spec.cols) AS x));
    END IF;
  END LOOP;
END $$;

INSERT INTO schema_migrations (version)
VALUES ('020_align_production')
ON CONFLICT (version) DO NOTHING;

COMMIT;
