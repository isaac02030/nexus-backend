-- Aviso por e-mail de que há uma decisão sobre a conta: marca de «já avisado».
-- Só acrescenta uma coluna em moderation_decisions (036). Nenhum valor que já
-- existe muda e nenhuma linha sai.
-- NÃO APLICAR sem o sim final do dono do projeto; backup e ensaio antes, e só
-- com a tela «Decisões sobre sua conta» (o link do e-mail) e a Política de
-- Privacidade que conta este e-mail no ar.
-- Os papéis não precisam ser reaplicados: a permissão é da tabela, e vale para a
-- coluna nova. scripts/sql/038-depois.sql confere.
--
-- notified_at:
--   vazia       falta avisar (toda decisão nova nasce assim);
--   uma data    o e-mail que contou desta decisão saiu nessa hora;
--   -infinity   não gera e-mail: decisão de antes desta migração, ou que passou
--               do prazo sem conseguir avisar (lib/decision-notice.js).
--
-- Precisa da 036. Ordem: esta migração, depois o servidor. Servidor novo sem
-- ela: nenhum e-mail sai e as medidas funcionam igual. Servidor antigo com ela:
-- age como antes; o que ele registrar é avisado pelo servidor novo, se este
-- subir no prazo (lib/decision-notice.js).
--
-- Pode rodar de novo sem problema: o -infinity só entra na primeira vez.
--
-- Para voltar atrás, volte o servidor e mantenha a coluna. Apagar
-- (scripts/sql/038-volta-so-ensaio.sql) perde quem já foi avisado.

BEGIN;

SET LOCAL lock_timeout = '3s';

-- O valor padrão preenche as linhas que já existem, sem reescrever a tabela; logo
-- depois ele sai, na mesma transação, e as novas nascem vazias.
ALTER TABLE moderation_decisions ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ DEFAULT '-infinity';
ALTER TABLE moderation_decisions ALTER COLUMN notified_at DROP DEFAULT;

COMMENT ON COLUMN moderation_decisions.notified_at IS
  'Quando saiu o e-mail avisando que há uma decisão. Vazia: falta avisar. -infinity: não avisa mais (anterior à migração 038, ou prazo vencido).';

INSERT INTO schema_migrations (version)
VALUES ('038_decision_notified_at')
ON CONFLICT (version) DO NOTHING;

COMMIT;
