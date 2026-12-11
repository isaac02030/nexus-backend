-- Grande Irmão do Duo (decisões de 07/12: «Sim nas 3» e frases do bloco A).
-- Só acrescenta duas tabelas novas, vazias. Nenhuma linha existente muda.
-- Safe to run more than once: no DROP, no UPDATE, no DELETE.
-- NÃO APLICAR sem o sim do dono do projeto; backup antes.
-- Só vai ao ar junto com a Privacidade e os Termos beta-4 (novo aceite) e
-- depois do aviso ao profissional e à advogada.
--
-- duo_assistant_consents: o aceite próprio de cada pessoa, por missão Duo,
--   separado dos Termos (LGPD art. 11, I): a hora do servidor e a versão do
--   texto. pair_started_at copia o de missions no momento do aceite: o aceite
--   vale só para AQUELE par (com outro parceiro, a pessoa aceita de novo).
--   Sem linha = sem aceite = a rota de perguntas recusa.
-- duo_assistant_notes: as notas da dupla. Cada linha é uma pergunta e a
--   resposta da IA, com quem perguntou. Crise nunca entra (o filtro roda
--   antes de gravar), nem a resposta reserva. pair_started_at como acima:
--   a nota só aparece para o par em que foi feita.
--
-- Prazo (a aplicação apaga; lib/duo-assistant.js e lib/mission-context-cleanup.js):
-- - fim da missão (concluída ou abandonada): tudo da missão, para os dois;
-- - alguém sai do Duo, continua em Solo, bloqueia ou apaga a conta: tudo do
--   par (as notas somem para os dois, decisão de 07/12);
-- - a pessoa retira o aceite: as notas dela e o aceite dela.
-- A rotina periódica apaga também o que sobrar de par que já não existe.
-- ON DELETE CASCADE nas duas chaves é a segunda trava.
--
-- Para voltar atrás (perde as notas da dupla e os aceites):
--   DROP TABLE IF EXISTS duo_assistant_notes;
--   DROP TABLE IF EXISTS duo_assistant_consents;
--   DELETE FROM schema_migrations WHERE version = '023_duo_assistant_notes';

BEGIN;

SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS duo_assistant_consents (
  mission_id INTEGER NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pair_started_at TIMESTAMP NOT NULL,
  version VARCHAR(40) NOT NULL,
  consented_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (mission_id, user_id)
);

COMMENT ON TABLE duo_assistant_consents IS
  'Aceite próprio do Grande Irmão do Duo, por pessoa e missão Duo, com hora e versão. Vale só para o par de pair_started_at.';

CREATE TABLE IF NOT EXISTS duo_assistant_notes (
  id BIGSERIAL PRIMARY KEY,
  mission_id INTEGER NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  pair_started_at TIMESTAMP NOT NULL,
  author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question TEXT NOT NULL CHECK (char_length(question) BETWEEN 1 AND 500),
  answer TEXT NOT NULL CHECK (char_length(answer) BETWEEN 1 AND 12000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE duo_assistant_notes IS
  'Notas da dupla: pergunta ao Grande Irmão e a resposta, vistas pelos dois do par. Apagadas no fim da missão ou do par.';

CREATE INDEX IF NOT EXISTS idx_duo_assistant_notes_mission
  ON duo_assistant_notes (mission_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_duo_assistant_notes_author
  ON duo_assistant_notes (author_id);
CREATE INDEX IF NOT EXISTS idx_duo_assistant_consents_user
  ON duo_assistant_consents (user_id);

INSERT INTO schema_migrations (version)
VALUES ('023_duo_assistant_notes')
ON CONFLICT (version) DO NOTHING;

COMMIT;
