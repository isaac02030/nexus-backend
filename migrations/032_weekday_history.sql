-- Trocar os dias da semana de uma missão que já começou (27/12), PR 1 de 2.
-- Só acrescenta uma coluna vazia. Nenhuma linha muda nem sai.
-- NÃO APLICAR sem o sim final do dono do projeto; backup e ensaio antes.
-- Depois de aplicar, reaplicar scripts/sql/papel-do-app.sql (nenhuma tabela
-- nova; é a regra depois de toda migração).
--
-- missions.weekday_history: as trocas, em ordem, [{ "from_day": 15,
--   "days": [1, 2, 4] }]. from_day é o número do Dia da missão em que os dias
--   novos passam a valer. NULL = nunca trocou. missions.mission_weekdays
--   continua com os dias ORIGINAIS. O Dia N usa a última troca com
--   from_day <= N. A regra completa (dias válidos, uma troca) é do servidor.
--   Sai junto com a missão.
--
-- Ordem segura: esta migração, depois o servidor que lê a coluna, e só depois
-- a rota que grava. O servidor também funciona sem ela.
--
-- Pode rodar de novo sem problema.
--
-- Para voltar atrás: desligue só a rota que grava e MANTENHA a leitura. Depois
-- da primeira troca, apagar a coluna ou voltar a um servidor que não a lê
-- recontaria os dias já passados depois da troca. Só apague se esta consulta
-- der 0: SELECT COUNT(*) FROM missions WHERE weekday_history IS NOT NULL;
--   BEGIN;
--   SET LOCAL lock_timeout = '3s';
--   ALTER TABLE missions DROP COLUMN IF EXISTS weekday_history;
--   DELETE FROM schema_migrations WHERE version = '032_weekday_history';
--   COMMIT;

BEGIN;

SET LOCAL lock_timeout = '3s';

ALTER TABLE missions
  ADD COLUMN IF NOT EXISTS weekday_history JSONB
    CONSTRAINT missions_weekday_history_check CHECK (jsonb_typeof(weekday_history) = 'array');

COMMENT ON COLUMN missions.weekday_history IS
  'Trocas dos dias da semana: [{from_day, days}]. O Dia N usa a última com from_day <= N; antes dela, mission_weekdays. NULL = nunca trocou.';

INSERT INTO schema_migrations (version)
VALUES ('032_weekday_history')
ON CONFLICT (version) DO NOTHING;

COMMIT;
