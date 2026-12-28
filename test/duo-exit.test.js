// Fim do Duo na mesma missão (lib/duo-exit.js), com banco simulado: quem sai
// leva o texto privado, quem fica não perde o seu, tudo numa transação.
// O Postgres de verdade está em test/duo-exit-pg.test.js.
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const { describe, test, mock, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { endSameMissionDuo } = require('../lib/duo-exit');
const { MISSION_COLUMNS_PUBLIC, MISSION_COLUMNS_PRIVATE, OWNER_ONLY_COLUMNS } = require('../lib/mission-public');

const DONO = 1;
const PARCEIRO = 2;
const st = {};
let soltos = 0;

function handle(sql, params = []) {
  const text = String(sql).replace(/\s+/g, ' ').trim();
  st.log.push({ text, params });
  const falha = st.falhas.find((f) => f.re.test(text));
  if (falha) throw Object.assign(new Error('simulado'), { code: falha.code });
  if (/^SELECT \* FROM missions/.test(text)) return { rows: st.missao ? [{ ...st.missao }] : [] };
  return { rows: [], rowCount: 1 };
}

beforeEach(() => {
  Object.assign(st, { log: [], falhas: [], missao: { id: 7, user_id: DONO, partner_id: PARCEIRO, mode: 'parceiro', status: 'active' } });
  soltos = 0;
});
mock.method(Pool.prototype, 'connect', async () => ({ query: async (s, p) => handle(s, p), release() { soltos += 1; } }));
after(() => mock.restoreAll());

const textos = () => st.log.map((l) => l.text);
const achar = (re) => st.log.filter((l) => re.test(l.text));

describe('sair do Duo na mesma missão', { concurrency: 1 }, () => {
  for (const [nome, quem, opcoes] of [['o dono sai', DONO, {}], ['o parceiro continua', PARCEIRO, { stay: true }]]) {
    test(`${nome}: a missão muda de mãos sem o que era só do dono`, async () => {
      assert.equal(await endSameMissionDuo(7, quem, opcoes), true);
      const [troca] = achar(/^UPDATE missions SET user_id = partner_id/);
      for (const c of ['commitment_window = NULL', 'description = NULL', "user_contact = CASE WHEN mode = 'rival' THEN NULL ELSE partner_contact END", 'partner_contact = NULL']) assert.ok(troca.text.includes(c), c);
      assert.equal(achar(/^UPDATE missions SET urge_plan = NULL/).length, 1);
      // Só as notas de quem saiu, só desta missão.
      const [notas] = achar(/^UPDATE checkins SET note = NULL/);
      assert.match(notas.text, /WHERE mission_id = \$1 AND user_id = \$2/);
      assert.deepEqual(notas.params, [7, DONO]);
      // O que o par já via no Duo não é tocado.
      assert.doesNotMatch(textos().join(' '), /(title|why_it_matters|fallback_plan|daily_minimum|subject|study_\w+) =/);
    });
  }

  for (const [nome, quem, opcoes] of [['o parceiro sai', PARCEIRO, {}], ['o dono continua', DONO, { stay: true }]]) {
    test(`negado: ${nome}: nada do dono, que fica, é apagado`, async () => {
      assert.equal(await endSameMissionDuo(7, quem, opcoes), true);
      assert.doesNotMatch(textos().join(' '), /commitment_window|urge_plan|description|user_contact = (?!CASE WHEN mode = 'rival' THEN NULL ELSE user_contact END)|user_id = partner_id|UPDATE checkins/);
      assert.equal(achar(/^UPDATE missions SET partner_id = NULL, mode = 'solo', user_contact = CASE WHEN mode = 'rival' THEN NULL ELSE user_contact END, partner_contact = NULL/).length, 1);
    });
  }

  test('descrição, memória, notas da dupla e aceites saem antes do COMMIT, com a missão travada', async () => {
    await endSameMissionDuo(7, PARCEIRO);
    const t = textos();
    assert.equal(t[0], 'BEGIN');
    assert.match(t[1], /FOR UPDATE$/);
    assert.equal(t[t.length - 1], 'COMMIT');
    for (const re of [/^UPDATE missions SET context = NULL/, /^DELETE FROM assistant_contexts/, /^DELETE FROM duo_assistant_notes/, /^DELETE FROM duo_assistant_consents/]) {
      assert.equal(achar(re).length, 1, String(re));
    }
    assert.equal(soltos, 1);
  });

  test('negado: fora do Duo (sem missão, sem parceiro ou já em Solo) nada muda', async () => {
    for (const missao of [null, { ...st.missao, partner_id: null }, { ...st.missao, mode: 'solo' }]) {
      st.log = [];
      st.missao = missao;
      assert.equal(await endSameMissionDuo(7, DONO), false);
      assert.deepEqual(textos().filter((x) => !/^SELECT/.test(x)), ['BEGIN', 'ROLLBACK']);
    }
  });

  test('negado: se apagar falha, nada é gravado e o erro sobe', async () => {
    for (const re of [/SET urge_plan = NULL/, /SET note = NULL/, /SET context = NULL/, /FROM duo_assistant_notes/]) {
      st.log = [];
      st.falhas = [{ re, code: '57014' }];
      await assert.rejects(endSameMissionDuo(7, DONO), { code: '57014' });
      assert.ok(!textos().includes('COMMIT'), String(re));
      assert.equal(textos().at(-1), 'ROLLBACK');
    }
    assert.equal(soltos, 4);
  });

  test('sem a migração (coluna ou tabela ausente): desfaz só o passo e a saída segue', async () => {
    st.falhas = [{ re: /SET urge_plan = NULL/, code: '42703' }, { re: /FROM duo_assistant_/, code: '42P01' }];
    assert.equal(await endSameMissionDuo(7, DONO), true);
    assert.equal(achar(/^ROLLBACK TO SAVEPOINT texto_do_par$/).length, 3);
    assert.equal(textos().at(-1), 'COMMIT');
  });
});

test('toda coluna da missão tem destino decidido quando ela muda de mãos', () => {
  const APAGADAS = ['commitment_window', 'urge_plan', 'context', 'description', 'user_contact', 'partner_contact'];
  const O_PAR_JA_VIA = ['title', 'category', 'daily_minimum', 'why_it_matters', 'fallback_plan', 'study_focus',
    'study_current_stage', 'study_target_outcome', 'subject', 'area', 'level', 'proof_mode', 'mission_weekdays', 'direction',
    'direction_switched_at', 'weekday_history'];
  const SEM_TEXTO = ['id', 'user_id', 'partner_id', 'mode', 'match_preference', 'duration_days', 'user_score', 'partner_score', 'status',
    'started_at', 'partner_started_at', 'pair_started_at', 'ends_at', 'merged_into_id', 'created_at'];
  // As duas listas de lib/mission-public.js já são conferidas contra as migrações.
  assert.deepEqual([...MISSION_COLUMNS_PUBLIC, ...MISSION_COLUMNS_PRIVATE].sort(), [...APAGADAS, ...O_PAR_JA_VIA, ...SEM_TEXTO].sort());
  for (const c of [...OWNER_ONLY_COLUMNS, ...MISSION_COLUMNS_PRIVATE]) assert.ok(APAGADAS.includes(c), c);
  const codigo = fs.readFileSync(path.join(__dirname, '..', 'lib', 'duo-exit.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  for (const c of APAGADAS) assert.match(codigo, new RegExp(`${c} = (NULL|CASE WHEN mode = 'rival' THEN NULL ELSE partner_contact END)`), c);
});
