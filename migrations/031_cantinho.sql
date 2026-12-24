-- Cantinho do urso (lojinha, PR B; catálogo aprovado em 23/12).
-- Só acrescenta: uma coluna vazia e três regras (CHECK) que passam a aceitar
-- também os itens e a forma «costura». Nenhuma linha muda nem sai.
-- NÃO APLICAR sem o sim final do dono do projeto; backup e ensaio antes.
-- Precisa da 030. Depois de aplicar, reaplicar scripts/sql/papel-do-app.sql
-- (nenhuma tabela nova; é a regra depois de toda migração).
--
-- coin_ledger: ganha reason 'item' + source_key 'item:<nome>' (amount -preço).
--   A regra aceita qualquer nome de 3 a 20 letras minúsculas: peça nova não
--   pede outra migração. Quem decide o que existe e o preço é lib/coins.js.
--   A forma 'forma:costura' também entra na lista.
-- users.trail_shape: aceita também 'costura'.
-- users.cantinho_items: o que está no cantinho agora. NULL = nada. Quantos
--   cabem em cada lugar (cabeça, pescoço, chão) é regra do servidor
--   (PLACE_LIMITS em lib/coins.js). O limite de 8 aqui é só uma folga de
--   segurança: lugar novo ou peça nova não pede outra migração.
--
-- As regras antigas são trocadas pelo nome, sem IF EXISTS de propósito: se um
-- nome for outro, a migração para e nada muda (é tudo uma transação).
-- Pode rodar de novo sem problema.
--
-- Para voltar atrás, primeiro volte o código (sozinho já basta: a coluna e as
-- trocas ficam guardadas). Para desfazer também o banco (apaga as trocas de
-- itens e da costura, e as moedas delas voltam ao saldo; perde a escolha do
-- cantinho), numa transação:
--   BEGIN;
--   SET LOCAL lock_timeout = '3s';
--   DELETE FROM coin_ledger WHERE reason = 'item' OR source_key = 'forma:costura';
--   UPDATE users SET trail_shape = NULL WHERE trail_shape = 'costura';
--   ALTER TABLE users DROP COLUMN IF EXISTS cantinho_items;
--   ALTER TABLE users DROP CONSTRAINT users_trail_shape_check;
--   ALTER TABLE users ADD CONSTRAINT users_trail_shape_check
--     CHECK (trail_shape IN ('bolinha', 'folha', 'arco'));
--   ALTER TABLE coin_ledger DROP CONSTRAINT coin_ledger_reason_check;
--   ALTER TABLE coin_ledger ADD CONSTRAINT coin_ledger_reason_check
--     CHECK (reason IN ('dia', 'forma'));
--   ALTER TABLE coin_ledger DROP CONSTRAINT coin_ledger_check;
--   ALTER TABLE coin_ledger ADD CONSTRAINT coin_ledger_check CHECK (
--     (reason = 'dia' AND amount = 1 AND source_key ~ '^dia:[0-9]{4}-[0-9]{2}-[0-9]{2}$')
--     OR (reason = 'forma' AND amount < 0 AND source_key IN ('forma:bolinha', 'forma:folha', 'forma:arco'))
--   );
--   DELETE FROM schema_migrations WHERE version = '031_cantinho';
--   COMMIT;

BEGIN;

SET LOCAL lock_timeout = '3s';

-- users antes de coin_ledger: a mesma ordem da troca (routes/coins.js).
ALTER TABLE users DROP CONSTRAINT users_trail_shape_check;
ALTER TABLE users ADD CONSTRAINT users_trail_shape_check
  CHECK (trail_shape IN ('bolinha', 'folha', 'arco', 'costura'));

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS cantinho_items TEXT[]
    CONSTRAINT users_cantinho_items_check CHECK (cardinality(cantinho_items) <= 8);

COMMENT ON COLUMN users.cantinho_items IS
  'Itens no cantinho do urso agora. NULL = nada. O limite por lugar é regra do servidor.';

ALTER TABLE coin_ledger DROP CONSTRAINT coin_ledger_reason_check;
ALTER TABLE coin_ledger ADD CONSTRAINT coin_ledger_reason_check
  CHECK (reason IN ('dia', 'forma', 'item'));

ALTER TABLE coin_ledger DROP CONSTRAINT coin_ledger_check;
ALTER TABLE coin_ledger ADD CONSTRAINT coin_ledger_check CHECK (
  (reason = 'dia' AND amount = 1 AND source_key ~ '^dia:[0-9]{4}-[0-9]{2}-[0-9]{2}$')
  OR (reason = 'forma' AND amount < 0
      AND source_key IN ('forma:bolinha', 'forma:folha', 'forma:arco', 'forma:costura'))
  OR (reason = 'item' AND amount < 0 AND source_key ~ '^item:[a-z]{3,20}$')
);

COMMENT ON TABLE coin_ledger IS
  'Moedas: +1 por data com registro (só a data) e -preço por forma ou item trocado. Saldo = soma. Sai com a conta.';

INSERT INTO schema_migrations (version)
VALUES ('031_cantinho')
ON CONFLICT (version) DO NOTHING;

COMMIT;
