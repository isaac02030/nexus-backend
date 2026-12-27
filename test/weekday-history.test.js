// Histórico dos dias da missão (migração 032): leitura. Sem histórico, nada
// muda (comparado com a conta de antes, copiada aqui); com histórico, os dias
// antes de from_day ficam iguais.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const days = require('../lib/mission-days');
const { calculateRecoveryState } = require('../lib/recovery-state');
const { missionDaysDone } = require('../lib/community-participation');
const { dayDone } = require('../lib/community-feed');
const { publicMission } = require('../lib/mission-public');

// A conta como era antes da 032.
function antes(weekdays, start) {
  const lista = days.normalizeStoredWeekdays(weekdays);
  if (!lista || !(Number.isInteger(Number(start)) && start >= 1 && start <= 7)) return () => true;
  const chosen = new Set(lista);
  return (n) => chosen.has(days.weekdayForDay(start, n));
}
const conjuntos = [null];
for (let bits = 0; bits < 128; bits += 1) {
  const c = [1, 2, 3, 4, 5, 6, 7].filter((d) => bits & (1 << (d - 1)));
  if (c.length >= 3) conjuntos.push(c);
}
const linha = (check, ate = 30) => Array.from({ length: ate }, (_, i) => check(i + 1));

describe('histórico dos dias da missão', () => {
  test('sem histórico: igual à conta de antes, em todos os conjuntos de dias', () => {
    for (const c of conjuntos) {
      for (const start of [1, 2, 3, 4, 5, 6, 7, null]) {
        for (const vazio of [undefined, null, [], {}, 'x', [null], [{ from_day: 1, days: [1, 2, 3] }],
          [{ from_day: 8, days: [1, 1, 2] }], [{ from_day: '8', days: [1, 2, 3] }]]) {
          assert.deepEqual(linha(days.missionDayChecker(c, start, vazio)), linha(antes(c, start)));
        }
      }
    }
  });

  test('com histórico: antes de from_day os originais, depois os novos', () => {
    for (const c of conjuntos) {
      for (const start of [1, 4, 7]) {
        for (const novo of [[1, 2, 3], [2, 4, 6, 7], [1, 2, 3, 4, 5, 6, 7]]) {
          const visto = linha(days.missionDayChecker(c, start, [{ from_day: 15, days: novo }]));
          assert.deepEqual(visto.slice(0, 14), linha(antes(c, start)).slice(0, 14));
          assert.deepEqual(visto.slice(14), linha(antes(novo, start)).slice(14));
        }
      }
    }
  });

  test('duas trocas fora de ordem: vale a última com from_day <= N', () => {
    const check = days.missionDayChecker([1, 2, 3], 1, [{ from_day: 15, days: [5, 6, 7] }, { from_day: 8, days: [3, 4, 5] }]);
    assert.deepEqual(linha(check, 21).map((v, i) => (v ? i + 1 : 0)).filter(Boolean), [1, 2, 3, 10, 11, 12, 19, 20, 21]);
  });

  test('sequência, faltas, Brio, comunidade e rolagem iguais no dia da troca e nos anteriores', () => {
    const base = { id: 9, started_at: '2026-12-07T10:00:00Z', duration_days: 30, mission_weekdays: [1, 2, 3, 4, 5] };
    const trocada = { ...base, weekday_history: [{ from_day: 15, days: [2, 3, 4, 5, 6] }] };
    const feitos = new Set([1, 2, 3, 5, 8, 9, 10, 11, 12]);
    for (let hoje = 1; hoje <= 14; hoje += 1) {
      const now = new Date(Date.UTC(2026, 11, 6 + hoje, 12));
      const [a, b] = [base, trocada].map((m) => {
        const ctx = days.missionDayContextFor(m, null, 'Europe/Lisbon', now);
        return {
          dia: ctx.dayNumber,
          livre: ctx.isMissionDay(hoje),
          sequencia: days.currentStreak(feitos, hoje, ctx.isMissionDay),
          recuperacao: calculateRecoveryState(feitos, hoje, ctx.isMissionDay),
          total: days.countMissionDays(hoje, ctx.isMissionDay),
          comunidade: missionDaysDone({ ...m, done_days: [...feitos] }, {}, now),
          rolagem: dayDone([m], {}, new Map([[9, feitos]]), now)
        };
      });
      assert.equal(a.dia, hoje);
      assert.deepEqual(b, a, `dia ${hoje}`);
    }
    // Dia 20 (sábado) só é dia da missão com os dias novos; Dia 15 (segunda) deixou de ser.
    const ctx = days.missionDayContextFor(trocada, null, 'Europe/Lisbon', new Date('2026-12-26T12:00:00Z'));
    assert.deepEqual([ctx.isMissionDay(15), ctx.isMissionDay(20)], [false, true]);
    assert.equal(days.lastMissionDay(30, ctx.isMissionDay), 30);
  });

  test('missão sem dias escolhidos no começo, mas com histórico, também é recontada', () => {
    assert.equal(days.hasChosenWeekdays({ mission_weekdays: null }), false);
    assert.equal(days.hasChosenWeekdays({ mission_weekdays: null, weekday_history: [] }), false);
    assert.equal(days.hasChosenWeekdays({ mission_weekdays: [1, 2, 3] }), true);
    assert.equal(days.hasChosenWeekdays({ mission_weekdays: null, weekday_history: [{ from_day: 8, days: [1, 2, 3] }] }), true);
  });

  test('sai nas respostas da missão', () => {
    const weekday_history = [{ from_day: 8, days: [1, 2, 3] }];
    assert.deepEqual(publicMission({ id: 1, weekday_history }), { id: 1, weekday_history });
  });

  // Quem escolher colunas à mão e esquecer o histórico volta a contar errado.
  test('toda consulta que busca mission_weekdays à mão busca também weekday_history', () => {
    const raiz = path.join(__dirname, '..');
    let vistas = 0;
    for (const pasta of ['lib', 'routes', 'scripts', 'queries']) {
      if (!fs.existsSync(path.join(raiz, pasta))) continue;
      for (const nome of fs.readdirSync(path.join(raiz, pasta)).filter((n) => n.endsWith('.js'))) {
        const codigo = fs.readFileSync(path.join(raiz, pasta, nome), 'utf8').replace(/^\s*\/\/.*$/gm, '');
        for (const consulta of codigo.match(/`[^`]*`|"[^"\n]*"/g) || []) {
          if (!/SELECT/.test(consulta) || !/mission_weekdays/.test(consulta)) continue;
          vistas += 1;
          const conta = (re) => (consulta.match(re) || []).length;
          assert.ok(conta(/weekday_history/g) >= conta(/mission_weekdays/g), `${pasta}/${nome}: ${consulta.slice(0, 80)}`);
        }
      }
    }
    assert.ok(vistas >= 6, `poucas consultas vistas: ${vistas}`);
  });

  test('migração 032: só acrescenta uma coluna, pode repetir e diz como voltar', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '032_weekday_history.sql'), 'utf8');
    const corpo = sql.replace(/^--.*$/gm, '');
    assert.doesNotMatch(corpo, /\b(DROP|DELETE|UPDATE|TRUNCATE|NOT NULL|DEFAULT)\b/i);
    assert.match(corpo, /ADD COLUMN IF NOT EXISTS weekday_history JSONB/);
    assert.match(corpo, /SET LOCAL lock_timeout = '3s'/);
    assert.match(corpo, /VALUES \('032_weekday_history'\)\s*ON CONFLICT \(version\) DO NOTHING;\s*COMMIT;/);
    assert.match(sql, /--\s+DELETE FROM schema_migrations WHERE version = '032_weekday_history';/);
  });
});
