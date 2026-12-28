-- Motivo das decisões da equipe e resultado das denúncias.
-- Só acrescenta: duas tabelas vazias, uma função e um gatilho. Nenhuma linha
-- muda nem sai.
-- NÃO APLICAR sem o sim final do dono do projeto; backup e ensaio antes.
-- Depois de aplicar, reaplicar scripts/sql/papel-do-app.sql e papel-do-backup.sql.
--
-- moderation_decisions: o que foi feito com a conta ou com algo que a pessoa
--   publicou, qual das 4 regras (lib/moderation-decisions.js) e se foi
--   desfeito. NUNCA o texto, um nome, nem quem denunciou.
-- report_outcomes: o que quem denunciou pode saber, «removed» ou «kept» (pessoa:
--   sempre «reviewed»). Fica
--   à parte de propósito: não aponta para o item nem para quem o escreveu.
--
-- Sem chave estrangeira para users, de propósito. Quem escreve trava a própria
-- linha e depois o item; a equipe trava o item e gravaria aqui o autor: com a
-- chave, um esperaria pelo outro. O gatilho apaga as linhas junto com a conta,
-- como um ON DELETE CASCADE, também com um servidor antigo.
--
-- Precisa da 011, da 018 e da 035. Ordem segura: esta migração, depois o
-- servidor. O servidor novo sem ela: esconder sozinho continua, sem registrar;
-- esconder, apagar e suspender pela equipe e as duas listas respondem 503.
-- Um servidor antigo com ela: age como antes e não registra nada.
--
-- Pode rodar de novo sem problema.
--
-- Para voltar atrás, volte primeiro o servidor e mantenha as tabelas. Apagar
-- (scripts/sql/036-volta-so-ensaio.sql) perde os motivos já dados.

BEGIN;

SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS moderation_decisions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  measure VARCHAR(10) NOT NULL CHECK (measure IN ('suspended', 'hidden', 'deleted')),
  -- account: suspensão a partir da denúncia de uma pessoa, sem item.
  item_kind VARCHAR(20) NOT NULL
    CHECK (item_kind IN ('post', 'comment', 'message', 'community', 'community_mission', 'account')),
  item_id INTEGER,
  item_created_at TIMESTAMPTZ,
  -- Vazia só no comentário que saiu junto com o post: ninguém julgou o texto.
  rule SMALLINT CHECK (rule BETWEEN 1 AND 4),
  with_post BOOLEAN NOT NULL DEFAULT FALSE,
  from_report BOOLEAN NOT NULL,
  automatic BOOLEAN NOT NULL,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reverted_at TIMESTAMPTZ,
  CHECK ((rule IS NULL) = with_post),
  CHECK (NOT with_post OR (measure = 'deleted' AND item_kind = 'comment')),
  CHECK ((item_kind = 'account') = (item_id IS NULL)),
  CHECK (item_kind <> 'account' OR measure = 'suspended'),
  CHECK (measure <> 'deleted' OR reverted_at IS NULL)
);

-- Uma decisão de pé por medida e item, e uma suspensão de pé por conta.
CREATE UNIQUE INDEX IF NOT EXISTS idx_moderation_decisions_open_item
  ON moderation_decisions(measure, item_kind, item_id)
  WHERE reverted_at IS NULL AND measure <> 'suspended';
CREATE UNIQUE INDEX IF NOT EXISTS idx_moderation_decisions_open_suspension
  ON moderation_decisions(user_id)
  WHERE reverted_at IS NULL AND measure = 'suspended';
CREATE INDEX IF NOT EXISTS idx_moderation_decisions_user
  ON moderation_decisions(user_id, id DESC);

COMMENT ON TABLE moderation_decisions IS
  'O que a equipe ou o automático fez e qual das 4 regras. Sem texto, sem nome e sem quem denunciou.';

CREATE TABLE IF NOT EXISTS report_outcomes (
  id SERIAL PRIMARY KEY,
  reporter_id INTEGER NOT NULL,
  item_kind VARCHAR(20) NOT NULL
    CHECK (item_kind IN ('post', 'comment', 'message', 'community', 'community_mission', 'user')),
  -- Número da denúncia (não do item): só para não repetir.
  report_id INTEGER NOT NULL,
  outcome VARCHAR(10) NOT NULL CHECK (outcome IN ('removed', 'kept', 'reviewed')),
  reported_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Pessoa: sempre «reviewed», para não dizer se houve suspensão.
  CHECK ((item_kind = 'user') = (outcome = 'reviewed')),
  UNIQUE (item_kind, report_id)
);
CREATE INDEX IF NOT EXISTS idx_report_outcomes_reporter
  ON report_outcomes(reporter_id, id DESC);

COMMENT ON TABLE report_outcomes IS
  'O resultado que quem denunciou vê. Não diz o item, o autor nem se houve suspensão.';

-- SECURITY DEFINER: excluir a conta funciona mesmo antes de reaplicar o
-- papel-do-app.sql.
CREATE OR REPLACE FUNCTION delete_moderation_rows_with_user() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  DELETE FROM public.moderation_decisions WHERE user_id = OLD.id;
  DELETE FROM public.report_outcomes WHERE reporter_id = OLD.id;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS users_delete_moderation_rows ON users;
CREATE TRIGGER users_delete_moderation_rows
  AFTER DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION delete_moderation_rows_with_user();

INSERT INTO schema_migrations (version)
VALUES ('036_moderation_decisions')
ON CONFLICT (version) DO NOTHING;

COMMIT;
