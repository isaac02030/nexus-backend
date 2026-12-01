// Participar da comunidade por mérito (decisão de 30/11, item 2): 7 dias
// cumpridos numa missão da área. Banco simulado: nada de banco real, nenhum
// dado pessoal, nenhum segredo.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://127.0.0.1:5432/nexus_teste';

const rules = require('../lib/community-participation');
const { answerParticipation, fakeMission } = require('./helpers/participation-db');

// Executor simulado: só as consultas da regra.
function executorWith(missionsFor, clock = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push({ sql, params });
      const answer = answerParticipation(sql, params, missionsFor, clock);
      if (!answer) throw new Error(`consulta inesperada: ${sql}`);
      return answer;
    }
  };
}

describe('participar por mérito: a conta dos 7 dias', () => {
  test('o número e as frases aprovadas (01/12) ficam num lugar só', () => {
    assert.equal(rules.PARTICIPATION_DAYS, 7);
    assert.equal(rules.participationLockedMessage('mente', 3), 'Para participar, cumpra 7 dias numa missão de Mente. Faltam 3.');
    assert.equal(rules.participationLockedMessage('corpo', 7), 'Para participar, cumpra 7 dias numa missão de Corpo. Faltam 7.');
    assert.equal(rules.participationLockedMessage('rotina', 1), 'Para participar, cumpra 7 dias numa missão de Rotina. Falta 1.');
    assert.equal(rules.participationLockedMessage('mente', 7, false), 'Para participar, comece uma missão de Mente e cumpra 7 dias.');
  });

  test('denúncia aberta a toda conta 18+ (decisão de 01/12; constante fácil de trocar)', () => {
    assert.equal(rules.REPORT_NEEDS_PARTICIPATION, false);
  });

  test('negado: 6 dias não participa; 7 participa; mais de 7 continua 0 faltando', () => {
    assert.deepEqual(rules.participationFor(6, 'mente'), { allowed: false, days_done: 6, days_needed: 7, days_left: 1, area: 'mente', has_mission: true });
    assert.deepEqual(rules.participationFor(7, 'mente'), { allowed: true, days_done: 7, days_needed: 7, days_left: 0, area: 'mente', has_mission: true });
    assert.deepEqual(rules.participationFor(20, 'corpo'), { allowed: true, days_done: 20, days_needed: 7, days_left: 0, area: 'corpo', has_mission: true });
  });

  test('negado: comunidade sem área ou área inválida nunca libera', () => {
    assert.equal(rules.participationFor(30, null).allowed, false);
    assert.equal(rules.participationFor(30, 'saude').allowed, false);
    assert.equal(rules.participationLockedBody(rules.participationFor(30, null)).code, 'community_without_area');
  });

  test('corpo da recusa: 403 calmo com tudo o que a tela precisa', () => {
    const body = rules.participationLockedBody(rules.participationFor(4, 'rotina'));
    assert.deepEqual(body, {
      error: 'Para participar, cumpra 7 dias numa missão de Rotina. Faltam 3.',
      message: 'Para participar, cumpra 7 dias numa missão de Rotina. Faltam 3.',
      code: 'participation_locked',
      locked: true,
      area: 'rotina',
      days_done: 4,
      days_needed: 7,
      days_left: 3,
      has_mission: true
    });
  });

  test('sem nenhuma missão da área: «comece uma missão»; com missão e 0 dias: «Faltam 7.»', async () => {
    const none = await rules.participationOf(5, 'mente', executorWith(() => []));
    assert.equal(none.has_mission, false);
    assert.equal(rules.participationLockedBody(none).message, 'Para participar, comece uma missão de Mente e cumpra 7 dias.');
    const zero = await rules.participationOf(5, 'mente', executorWith(() => [fakeMission(1, 0)]));
    assert.equal(zero.has_mission, true);
    assert.equal(zero.days_done, 0);
    assert.equal(rules.participationLockedBody(zero).message, 'Para participar, cumpra 7 dias numa missão de Mente. Faltam 7.');
  });

  test('dias que contam numa missão: distintos, de 1 até o último dia', () => {
    const m = fakeMission(1, [1, 1, 2, 0, -3, 31, 2.5, 'x', 30]);
    assert.equal(rules.missionDaysDone(m, {}), 3); // 1, 2 e 30
  });

  test('negado: dia livre não conta (dias da semana escolhidos)', () => {
    // Dia 1 numa segunda (relógio do servidor; meio-dia, sem risco de fuso).
    const monday = new Date(2026, 10, 2, 12, 0, 0);
    assert.equal(monday.getDay(), 1);
    const m = fakeMission(1, [1, 2, 3, 4, 5, 6, 7, 8], { started_at: monday.toISOString(), mission_weekdays: [1, 2, 3, 4, 5] });
    // 6 = sábado e 7 = domingo ficam fora; 8 é segunda de novo.
    assert.equal(rules.missionDaysDone(m, {}), 6);
  });

  test('negado: por missão, sem somar: duas missões de 4 dias = 4', async () => {
    const exec = executorWith(() => [fakeMission(1, 4), fakeMission(2, 4)]);
    assert.equal(await rules.areaDaysDone(5, 'mente', exec), 4);
    const p = await rules.participationOf(5, 'mente', exec);
    assert.equal(p.allowed, false);
    assert.equal(p.days_left, 3);
  });

  test('vale a melhor missão da área (ativa, concluída ou abandonada)', async () => {
    const exec = executorWith(() => [fakeMission(1, 2), fakeMission(2, 7), fakeMission(3, 5)]);
    const p = await rules.participationOf(5, 'corpo', exec);
    assert.equal(p.allowed, true);
    assert.equal(p.days_done, 7);
    // O SQL não filtra status e pede só os check-ins da própria pessoa.
    const sql = exec.queries[0].sql.replace(/\s+/g, ' ');
    assert.doesNotMatch(sql, /status/);
    assert.match(sql, /ch\.user_id = \$1 AND ch\.completed = true/);
    assert.deepEqual(exec.queries[0].params, [5, 'corpo']);
  });

  test('sem missão da área: 0 dias, e nem consulta o relógio', async () => {
    const exec = executorWith(() => []);
    assert.equal(await rules.areaDaysDone(5, 'mente', exec), 0);
    assert.equal(exec.queries.length, 1);
  });

  test('negado: área inválida não consulta o banco', async () => {
    const exec = executorWith(() => { throw new Error('não devia consultar'); });
    assert.equal(await rules.areaDaysDone(5, 'saude', exec), 0);
    assert.equal((await rules.participationOf(5, null, exec)).allowed, false);
    assert.equal(exec.queries.length, 0);
  });
});
