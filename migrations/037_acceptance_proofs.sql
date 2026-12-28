-- Prova do aceite dos Termos depois que a conta é apagada.
-- Só acrescenta: uma tabela vazia, uma função e um gatilho nela. Nenhuma linha muda nem sai.
-- NÃO APLICAR sem o sim final do dono do projeto; backup e ensaio antes, e só
-- com a Política de Privacidade que explica esta guarda no ar.
-- Depois de aplicar, reaplicar scripts/sql/papel-do-app.sql (tira do app o que
-- ele não precisa) e papel-do-backup.sql (o backup precisa ler).
--
-- acceptance_proofs: uma linha por conta excluída que tinha aceite registrado.
--   Sem e-mail, número da conta, IP, aparelho nem data de nascimento. O código
--   só se confere com o e-mail E a chave ACCEPTANCE_PROOF_KEY, que não fica no
--   banco (lib/acceptance-proof.js; conferir: scripts/acceptance-proof-check.js).
--   Contas apagadas antes desta migração ficam de fora.
--
-- O app só insere, apaga as vencidas e lê apagar_em: não lê o código, a versão
-- nem as datas.
--
-- Precisa da 008. Ordem segura: a chave no provedor, esta migração, os papéis,
-- depois o servidor. ⚠️ Nunca mais rodar uma cópia de papel-do-app.sql anterior a
-- esta migração: ela devolve ao app a leitura desta tabela. O servidor novo sem ela (ou sem a chave) apaga a conta do
-- mesmo jeito e não guarda a prova. Um servidor antigo com ela também: a conta
-- sai e a tabela fica vazia.
--
-- Pode rodar de novo sem problema.
--
-- Para voltar atrás, volte primeiro o servidor e mantenha a tabela. Apagar
-- (scripts/sql/037-volta-so-ensaio.sql) perde as provas, sem recuperação.

BEGIN;

SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS acceptance_proofs (
  email_code CHAR(64) NOT NULL CHECK (email_code ~ '^[0-9a-f]{64}$'),
  -- Impressão curta da chave: diz qual chave usar para conferir.
  key_fingerprint CHAR(12) NOT NULL CHECK (key_fingerprint ~ '^[0-9a-f]{12}$'),
  terms_version VARCHAR(40) NOT NULL,
  terms_accepted_at TIMESTAMPTZ NOT NULL,
  -- NULL: a conta não tinha a confirmação 18+ registrada.
  age_statement VARCHAR(20) CHECK (age_statement = '18+ autodeclarado'),
  apagar_em TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '5 years')
);
CREATE INDEX IF NOT EXISTS idx_acceptance_proofs_code ON acceptance_proofs(email_code);
CREATE INDEX IF NOT EXISTS idx_acceptance_proofs_apagar_em ON acceptance_proofs(apagar_em);

COMMENT ON TABLE acceptance_proofs IS
  'Prova do aceite de contas excluídas, por 5 anos. Código no lugar do e-mail; a chave não fica no banco.';

-- O mesmo de papel-do-app.sql: a tabela já nasce sem o app poder ler.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN
    REVOKE ALL ON acceptance_proofs FROM nexus_app;
    GRANT INSERT, DELETE, SELECT (apagar_em) ON acceptance_proofs TO nexus_app;
  END IF;
END
$$;

-- O app apaga as vencidas, nunca uma no prazo, nem por engano no servidor. Quem
-- fez a migração não é afetado.
CREATE OR REPLACE FUNCTION keep_acceptance_proof_until_due() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF current_user = 'nexus_app' AND OLD.apagar_em > NOW() THEN
    RAISE EXCEPTION 'A prova do aceite ainda está no prazo.' USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END
$$;

DROP TRIGGER IF EXISTS acceptance_proofs_keep_until_due ON acceptance_proofs;
CREATE TRIGGER acceptance_proofs_keep_until_due
  BEFORE DELETE ON acceptance_proofs
  FOR EACH ROW EXECUTE FUNCTION keep_acceptance_proof_until_due();

INSERT INTO schema_migrations (version)
VALUES ('037_acceptance_proofs')
ON CONFLICT (version) DO NOTHING;

COMMIT;
