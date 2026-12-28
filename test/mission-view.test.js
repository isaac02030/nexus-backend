// O que da missão cada pessoa do par recebe (lib/mission-public.js): lista do
// permitido. Coluna nova em missions tem de ser classificada aqui.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const {
  MISSION_COLUMNS_PUBLIC, MISSION_COLUMNS_PRIVATE, MISSION_COMPUTED_PUBLIC, OWNER_ONLY_COLUMNS,
  RIVAL_VISIBLE, DUO_VISIBLE, canSeeField, hideCommitmentWindow, missionForViewer, publicMission
} = require('../lib/mission-public');

const linha = (mode) => ({
  ...Object.fromEntries([...MISSION_COLUMNS_PUBLIC, ...MISSION_COMPUTED_PUBLIC].map((c) => [c, `valor de ${c}`])),
  user_id: 1, partner_id: 2, mode
});
const campos = (o) => Object.keys(o).sort();

describe('missão: o que cada um recebe', () => {
  test('o dono recebe tudo o que é dele, em qualquer modo', () => {
    for (const mode of ['solo', 'parceiro', 'rival', null]) assert.deepEqual(missionForViewer(linha(mode), 1), linha(mode));
    assert.deepEqual(missionForViewer(linha('rival'), '1'), linha('rival'));
  });

  test('Duo: o parceiro recebe o mesmo de antes', () => {
    assert.deepEqual(missionForViewer(linha('parceiro'), 2), hideCommitmentWindow(linha('parceiro'), 2));
    for (const c of ['title', 'direction', 'daily_minimum', 'why_it_matters', 'mission_weekdays', 'weekday_history']) {
      assert.ok(DUO_VISIBLE.includes(c), c);
    }
  });

  test('negado: o rival só recebe a lista dele, sem nada do contrato', () => {
    assert.deepEqual(campos(missionForViewer(linha('rival'), 2)), [...RIVAL_VISIBLE].sort());
    for (const c of ['title', 'category', 'direction', 'description', 'daily_minimum', 'commitment_window', 'why_it_matters',
      'fallback_plan', 'proof_mode', 'study_focus', 'study_current_stage', 'study_target_outcome', 'level', 'area', 'subject',
      'context', 'urge_plan', 'mission_weekdays', 'weekday_history', 'started_at', 'ends_at', 'created_at', 'note']) {
      assert.ok(!RIVAL_VISIBLE.includes(c), c);
      assert.equal(canSeeField(linha('rival'), 2, c), false, c);
    }
  });

  test('negado: campo desconhecido, modo desconhecido ou leitor desconhecido: a lista menor', () => {
    assert.equal('coluna_nova' in missionForViewer({ ...linha('parceiro'), coluna_nova: 'x' }, 2), false);
    for (const mode of ['solo', null, undefined, 'outro']) {
      assert.deepEqual(campos(missionForViewer(linha(mode), 2)), [...RIVAL_VISIBLE].sort(), String(mode));
    }
    assert.equal('title' in missionForViewer(linha('rival'), undefined), false);
    assert.equal('title' in missionForViewer({ mode: 'rival', title: 'x' }, 0), false);
    assert.equal(missionForViewer(undefined, 2), undefined);
    assert.equal(missionForViewer(null, 2), null);
  });

  test('toda coluna pública é do Duo ou só do dono; nenhuma fica por decidir', () => {
    for (const c of MISSION_COLUMNS_PUBLIC) {
      assert.notEqual(DUO_VISIBLE.includes(c), OWNER_ONLY_COLUMNS.includes(c), `missions.${c}: Duo ou só do dono?`);
    }
    for (const c of [...RIVAL_VISIBLE, ...DUO_VISIBLE]) {
      assert.equal(publicMission({ [c]: 1 })[c], 1, `${c} não sai em nenhuma resposta`);
      assert.ok(!MISSION_COLUMNS_PRIVATE.includes(c), c);
    }
  });
});
