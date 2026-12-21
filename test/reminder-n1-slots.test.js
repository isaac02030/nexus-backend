// N1 (21/12): os horários dos avisos vêm de uma regra, não da pessoa.
// Até 3 por dia (1 nas missões de parar), folga de 2 h, silêncio 22h–8h,
// semente estável por pessoa e dia. Sem chamar a API real.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { buildSlotsByRule } = require('../lib/reminder-schedule');

function minutos(slot) {
  const [h, m] = slot.at.split(':').map(Number);
  return h * 60 + m;
}

describe('N1: slots por regra', () => {
  test('até 3 por dia, com folga de 2 h e dentro de 8h–21h', () => {
    const slots = buildSlotsByRule({ userId: 7, dateKey: '2026-12-21' });
    assert.equal(slots.length, 3);
    const ms = slots.map(minutos).sort((a, b) => a - b);
    for (const n of ms) {
      assert.ok(n >= 8 * 60 && n <= 21 * 60, 'fora da janela: ' + n);
    }
    for (let i = 1; i < ms.length; i += 1) {
      assert.ok(ms[i] - ms[i - 1] >= 120, 'folga menor que 2 h');
    }
  });

  test('a semente é estável: o mesmo dia dá os mesmos horários', () => {
    const a = buildSlotsByRule({ userId: 7, dateKey: '2026-12-21' });
    const b = buildSlotsByRule({ userId: 7, dateKey: '2026-12-21' });
    assert.deepEqual(a, b);
  });

  test('pessoa diferente ou dia diferente muda a escolha', () => {
    const a = buildSlotsByRule({ userId: 7, dateKey: '2026-12-21' });
    const b = buildSlotsByRule({ userId: 8, dateKey: '2026-12-21' });
    const c = buildSlotsByRule({ userId: 7, dateKey: '2026-12-22' });
    assert.notDeepEqual(a, b);
    assert.notDeepEqual(a, c);
  });

  test('missão de parar: 1 por dia', () => {
    const slots = buildSlotsByRule({ userId: 7, dateKey: '2026-12-21', quantos: 1 });
    assert.equal(slots.length, 1);
  });

  test('o horário antigo vira âncora do 1.º slot (se entre 8h e 22h)', () => {
    const slots = buildSlotsByRule({ userId: 3, dateKey: '2026-12-21', horarioAntigo: '19:30' });
    assert.equal(slots[0].at, '19:30');
  });

  test('horário antigo fora da janela não vira âncora', () => {
    const slots = buildSlotsByRule({ userId: 3, dateKey: '2026-12-21', horarioAntigo: '23:30' });
    assert.notEqual(slots[0].at, '23:30');
    assert.ok(minutos(slots[0]) <= 21 * 60);
  });

  test('a janela do Contrato com HH:MM serve de âncora', () => {
    const slots = buildSlotsByRule({ userId: 3, dateKey: '2026-12-21', janelaDoContrato: 'terças às 18:30, na biblioteca' });
    assert.equal(slots[0].at, '18:30');
  });

  test('caso negado: nunca há slot às 22h ou depois, nem antes das 8h', () => {
    for (let id = 1; id <= 40; id += 1) {
      for (const dia of ['2026-12-21', '2026-12-22', '2026-12-23']) {
        for (const slot of buildSlotsByRule({ userId: id, dateKey: dia })) {
          const n = minutos(slot);
          assert.ok(n >= 8 * 60 && n <= 21 * 60, 'slot fora da janela: ' + slot.at + ' (user ' + id + ')');
        }
      }
    }
  });

  test('quem some: 3 dias 1/dia, 7 dias só a mensagem de volta', () => {
    const { ruleReminderCount } = require('../lib/reminder-schedule');
    assert.deepEqual(ruleReminderCount({ diasSemAbrir: 0 }), { volta: false, quantos: 3 });
    assert.deepEqual(ruleReminderCount({ diasSemAbrir: 0, direcao: 'menos' }), { volta: false, quantos: 1 });
    assert.deepEqual(ruleReminderCount({ diasSemAbrir: 3 }), { volta: false, quantos: 1 });
    assert.deepEqual(ruleReminderCount({ diasSemAbrir: 3, direcao: 'menos' }), { volta: false, quantos: 1 });
    assert.deepEqual(ruleReminderCount({ diasSemAbrir: 7 }), { volta: true, quantos: 0 });
    assert.deepEqual(ruleReminderCount({ diasSemAbrir: 30 }), { volta: true, quantos: 0 });
  });

  test('fuso sem horário vai ao modo da regra; sem fuso fica no legado', () => {
    const { resolveReminderSettings } = require('../lib/reminder-schedule');
    assert.equal(resolveReminderSettings(null, 'Europe/Lisbon').mode, 'regra');
    assert.equal(resolveReminderSettings(null, null).mode, 'legacy');
    assert.equal(resolveReminderSettings('20:00', 'Europe/Lisbon').mode, 'chosen');
    assert.equal(resolveReminderSettings('20:00', 'Fuso/Inventado').mode, 'invalid');
  });
});
