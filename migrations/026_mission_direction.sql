-- Missão de parar + troca única (Parte 5, 18/12).
-- Só acrescenta colunas, com o molde da 024 e da 025. Nenhuma linha muda:
-- as missões antigas ficam com direction, urge_plan e direction_switched_at
-- vazios (NULL) e os check-ins antigos com relapse FALSE.
-- NÃO APLICAR sem o sim final do dono do projeto; backup e ensaio antes.
--
-- missions.direction: 'mais' (começar/fazer mais) ou 'menos' (parar/diminuir).
--   NULL = missão antiga ou criada sem a escolha.
-- missions.urge_plan: «quando der vontade, eu faço…» (até 200 letras), só da
--   missão de parar. Dado do dono: o parceiro não vê.
--   O limite da missão de parar usa daily_minimum (sem coluna nova).
-- missions.direction_switched_at: quando a missão virou «de parar» pela troca
--   única. Preenchida = já trocou; não troca de novo.
-- checkins.relapse: TRUE quando a pessoa registrou o dia dizendo que passou do
--   limite. O dia conta e a sequência não zera; a marca é só do autor.
--
-- Para voltar atrás (perde a direção, o plano da vontade, a marca da troca e
-- a marca da recaída; deixar as colunas sem uso também serve):
--   ALTER TABLE missions DROP CONSTRAINT IF EXISTS missions_direction_valida;
--   ALTER TABLE missions DROP COLUMN IF EXISTS direction;
--   ALTER TABLE missions DROP COLUMN IF EXISTS urge_plan;
--   ALTER TABLE missions DROP COLUMN IF EXISTS direction_switched_at;
--   ALTER TABLE checkins DROP COLUMN IF EXISTS relapse;
--   DELETE FROM schema_migrations WHERE version = '026_mission_direction';

BEGIN;

SET LOCAL lock_timeout = '3s';

ALTER TABLE missions
  ADD COLUMN IF NOT EXISTS direction VARCHAR(5),
  ADD COLUMN IF NOT EXISTS urge_plan VARCHAR(200),
  ADD COLUMN IF NOT EXISTS direction_switched_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'missions_direction_valida'
      AND conrelid = 'missions'::regclass
  ) THEN
    ALTER TABLE missions
      ADD CONSTRAINT missions_direction_valida
      CHECK (direction IS NULL OR direction IN ('mais', 'menos'));
  END IF;
END $$;

ALTER TABLE checkins
  ADD COLUMN IF NOT EXISTS relapse BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN missions.direction IS
  'mais (começar/fazer mais) ou menos (parar/diminuir). NULL = missão antiga.';
COMMENT ON COLUMN missions.urge_plan IS
  'Quando der vontade, eu faço... (missão de parar). Só o dono vê.';
COMMENT ON COLUMN missions.direction_switched_at IS
  'Quando a missão virou de parar pela troca única. Preenchida = não troca de novo.';
COMMENT ON COLUMN checkins.relapse IS
  'TRUE quando o dia foi registrado com recaída. O dia conta; a marca é só do autor.';

INSERT INTO schema_migrations (version)
VALUES ('026_mission_direction')
ON CONFLICT (version) DO NOTHING;

COMMIT;
