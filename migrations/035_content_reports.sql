-- Denunciar maratona, comunidade criada e pessoa (plano de moderação, parte 5).
-- Só acrescenta: uma tabela vazia e duas colunas vazias em duas tabelas. Nenhuma
-- linha muda nem sai.
-- NÃO APLICAR sem o sim final do dono do projeto; backup e ensaio antes.
-- Depois de aplicar, reaplicar scripts/sql/papel-do-app.sql (tabela nova: o
-- nexus_app precisa ler e gravar; se o papel já foi aplicado por este mesmo
-- usuário, a permissão já nasce com a tabela).
--
-- content_reports: uma denúncia por pessoa por item, e cada linha aponta para
--   UM item (maratona, comunidade ou pessoa). resolved_at: quando a equipe
--   ignorou ou restaurou; só contam as que ainda estão sem ele.
--   Sai com a conta de quem denunciou e com o item (ou a pessoa) denunciado.
--   Pessoa: guarda de onde ela foi vista (source) e o item de origem, sem
--   copiar o texto. Se o item sai, a ligação fica vazia. Depois de
--   resolvida, a mesma conta pode denunciar a mesma pessoa de novo.
-- communities e community_missions: hidden_at (escondida; NULL = visível) e
--   restored_at (última vez que a equipe restaurou ou ignorou). Nada é apagado.
--
-- Precisa da 017 (maratona) e da 018 (comentários). A 033 está reservada e a
-- 034 é a suspensão; esta não depende dessas duas.
-- Ordem segura: esta migração, depois o servidor. O servidor também funciona
-- sem ela: nada fica escondido, e denunciar responde 503.
--
-- Pode rodar de novo sem problema.
--
-- Para voltar atrás, volte primeiro o servidor e mantenha a tabela e as
-- colunas. Um servidor antigo mostra de novo o que estava escondido. Apagar
-- perde as denúncias:
--   BEGIN;
--   SET LOCAL lock_timeout = '3s';
--   DROP TABLE IF EXISTS content_reports;
--   ALTER TABLE communities DROP COLUMN IF EXISTS hidden_at, DROP COLUMN IF EXISTS restored_at;
--   ALTER TABLE community_missions DROP COLUMN IF EXISTS hidden_at, DROP COLUMN IF EXISTS restored_at;
--   DELETE FROM schema_migrations WHERE version = '035_content_reports';
--   COMMIT;

BEGIN;

SET LOCAL lock_timeout = '3s';

ALTER TABLE communities
  ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS restored_at TIMESTAMPTZ;
ALTER TABLE community_missions
  ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS restored_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS content_reports (
  id SERIAL PRIMARY KEY,
  reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  community_id INTEGER REFERENCES communities(id) ON DELETE CASCADE,
  community_mission_id INTEGER REFERENCES community_missions(id) ON DELETE CASCADE,
  reported_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  -- Só na denúncia de pessoa: onde ela foi vista.
  source VARCHAR(20)
    CHECK (source IN ('post', 'comment', 'community', 'community_mission', 'ranking')),
  source_post_id INTEGER REFERENCES community_posts(id) ON DELETE SET NULL,
  source_comment_id INTEGER REFERENCES community_comments(id) ON DELETE SET NULL,
  -- Comunidade: a denunciada como origem, ou a do ranking.
  source_community_id INTEGER REFERENCES communities(id) ON DELETE SET NULL,
  source_community_mission_id INTEGER REFERENCES community_missions(id) ON DELETE SET NULL,
  reason VARCHAR(20) NOT NULL
    CHECK (reason IN ('perigoso', 'ofensa', 'improprio', 'spam', 'outro')),
  details TEXT CHECK (details IS NULL OR char_length(details) <= 280),
  -- "perigoso" que esconde sozinha: no máximo 3 por pessoa em 24 horas.
  fast_track BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  CHECK (num_nonnulls(community_id, community_mission_id, reported_user_id) = 1),
  CHECK (reported_user_id <> reporter_id),
  CHECK ((source IS NULL) = (reported_user_id IS NULL)),
  CHECK (source_post_id IS NULL OR source = 'post'),
  CHECK (source_comment_id IS NULL OR source = 'comment'),
  CHECK (source_community_id IS NULL OR source IN ('community', 'ranking')),
  CHECK (source_community_mission_id IS NULL OR source = 'community_mission'),
  UNIQUE (community_id, reporter_id),
  UNIQUE (community_mission_id, reporter_id)
);

-- Pessoa: 1 denúncia ABERTA por conta.
CREATE UNIQUE INDEX IF NOT EXISTS idx_content_reports_open_person
  ON content_reports(reported_user_id, reporter_id) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_content_reports_person
  ON content_reports(reported_user_id) WHERE reported_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_content_reports_source_post
  ON content_reports(source_post_id) WHERE source_post_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_content_reports_source_comment
  ON content_reports(source_comment_id) WHERE source_comment_id IS NOT NULL;

COMMENT ON TABLE content_reports IS
  'Denúncia de maratona, comunidade criada ou pessoa: 1 por pessoa por item. A equipe vê o item e o motivo, nunca quem denunciou.';
COMMENT ON COLUMN communities.restored_at IS
  'Última vez que a equipe restaurou ou ignorou. Depois disso, só 3 denúncias novas escondem sozinhas.';
COMMENT ON COLUMN communities.hidden_at IS
  'Quando a comunidade foi escondida por denúncias ou pela equipe. NULL = visível.';
COMMENT ON COLUMN community_missions.restored_at IS
  'Última vez que a equipe restaurou ou ignorou. Depois disso, só 3 denúncias novas escondem sozinhas.';
COMMENT ON COLUMN community_missions.hidden_at IS
  'Quando a maratona foi escondida por denúncias ou pela equipe. NULL = visível.';

CREATE INDEX IF NOT EXISTS idx_content_reports_reporter
  ON content_reports(reporter_id, created_at DESC);

INSERT INTO schema_migrations (version)
VALUES ('035_content_reports')
ON CONFLICT (version) DO NOTHING;

COMMIT;
