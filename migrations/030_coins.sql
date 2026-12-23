-- Moedas (moedas e perfil, PR B; decisão de 22/12).
-- Só acrescenta: uma tabela nova e vazia e uma coluna vazia. Nenhuma linha muda.
-- NÃO APLICAR sem o sim final do dono do projeto; backup e ensaio antes.
-- Depois de aplicar, reaplicar scripts/sql/papel-do-app.sql (tabela nova).
--
-- coin_ledger: cada ganho ou troca de moedas da pessoa. Saldo = soma.
--   reason 'dia'   + source_key 'dia:AAAA-MM-DD'  (amount +1): 1 por data com
--     registro. Só a data: nada diz se foi check-in, dia difícil, «ontem» ou
--     «passei do limite».
--   reason 'forma' + source_key 'forma:<nome>'   (amount -preço): a troca.
--   UNIQUE(user_id, source_key): a mesma data não paga duas vezes e a mesma
--   forma não é comprada duas vezes. Sai com a conta (ON DELETE CASCADE e
--   passo explícito em lib/account-deletion.js).
-- users.trail_shape: a forma em uso nos dias cumpridos. NULL = padrão.
--
-- Para voltar atrás (perde as moedas e as formas):
--   ALTER TABLE users DROP COLUMN IF EXISTS trail_shape;
--   DROP TABLE IF EXISTS coin_ledger;
--   DELETE FROM schema_migrations WHERE version = '030_coins';
--   e reiniciar o servidor.

BEGIN;

SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS coin_ledger (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount INTEGER NOT NULL CHECK (amount <> 0 AND amount BETWEEN -100 AND 1),
  reason VARCHAR(10) NOT NULL CHECK (reason IN ('dia', 'forma')),
  source_key VARCHAR(30) NOT NULL CHECK (
    (reason = 'dia' AND amount = 1 AND source_key ~ '^dia:[0-9]{4}-[0-9]{2}-[0-9]{2}$')
    OR (reason = 'forma' AND amount < 0 AND source_key IN ('forma:bolinha', 'forma:folha', 'forma:arco'))
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, source_key)
);

COMMENT ON TABLE coin_ledger IS
  'Moedas: +1 por data com registro (só a data) e -preço por forma trocada. Saldo = soma. Sai com a conta.';

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS trail_shape TEXT
    CONSTRAINT users_trail_shape_check CHECK (trail_shape IN ('bolinha', 'folha', 'arco'));

COMMENT ON COLUMN users.trail_shape IS
  'Forma em uso nos dias cumpridos da trilha. NULL = padrão.';

INSERT INTO schema_migrations (version)
VALUES ('030_coins')
ON CONFLICT (version) DO NOTHING;

COMMIT;
