// Missão de parar e o Grande Irmão (Parte 5, achado 1 do Argos, rodada 2).
// Com direction = 'menos', o limite diário não vai à IA (nem como «mínimo»,
// nem como meta) e as respostas sem IA não citam número de consumo.
// Caso negado: a missão de fazer mais continua igual (o mínimo vai e volta).
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const assistant = require('../routes/assistant');
const { buildDuoMissionContext } = require('../routes/assistant-duo');
const { generateNotification } = require('../vertice');

const LIMITE = '3 cigarros';
const base = {
  id: 7, user_id: 1, title: 'Fumar menos', category: 'habito', mode: 'solo', level: 'iniciante',
  daily_minimum: LIMITE, why_it_matters: 'respirar melhor', fallback_plan: 'recomeço amanhã',
  proof_mode: 'self_report', started_at: '2026-12-10T08:00:00Z', ends_at: '2027-01-09T08:00:00Z'
};
const parar = { ...base, direction: 'menos' };
const mais = { ...base, direction: 'mais' };
const CATEGORIAS = ['aprendizagem', 'fitness', 'criatividade', 'habito', 'rotina', 'outro'];
const PERGUNTAS = ['me dá um plano de 3 dias', 'estou travado', 'por que isso importa?', 'qual a prova?', 'e agora?'];
const checkins = [{ day_number: 2, completed: true, note: 'segurei a vontade' }];

function semMetaDeConsumo(texto, onde) {
  assert.ok(!texto.includes(LIMITE), `${onde}: o limite «${LIMITE}» apareceu`);
  assert.ok(!/m[ií]nimo/i.test(texto), `${onde}: falou em «mínimo»`);
  assert.ok(!/\bFech[ae]\b/.test(texto), `${onde}: mandou «Feche/Fecha»`);
  assert.ok(!/\d+\s*(cigarros?|copos?|doses?|por[cç][õo]es?|vezes)/i.test(texto), `${onde}: número de consumo`);
}

describe('prompt do Grande Irmão na missão de parar', () => {
  test('Solo: o limite não vai, o passo 3 vira cuidado e a regra de saúde continua', () => {
    const prompt = assistant.buildMissionContext(parar, 'como resisto hoje?', '', []);
    assert.ok(!prompt.includes(LIMITE));
    assert.ok(!prompt.includes('minimo diario'));
    assert.ok(!prompt.includes('a partir do mínimo combinado'));
    assert.match(prompt, /- tipo: missao de parar ou diminuir/);
    assert.match(prompt, /ação de cuidado ou de substituição/);
    assert.match(prompt, /Nunca cite número, quantidade, limite ou meta de consumo/);
    assert.match(prompt, /Nunca defina uma meta de consumo/);
    assert.match(prompt, /a última linha: uma ação de cuidado para hoje, sem número/);
  });

  test('Solo em dia livre: sem o limite', () => {
    const prompt = assistant.buildMissionContext(parar, 'e hoje?', '', [], { freeDay: true });
    assert.ok(!prompt.includes(LIMITE));
    assert.match(prompt, /Hoje é dia livre na missão/);
  });

  test('Duo: o limite também não vai', () => {
    const prompt = buildDuoMissionContext({ ...parar, mode: 'parceiro', partner_id: 2 }, 'como seguimos?');
    assert.ok(!prompt.includes(LIMITE));
    assert.ok(!prompt.includes('minimo diario'));
  });

  test('caso negado: missão de fazer mais (ou antiga, sem direção) continua com o mínimo', () => {
    for (const m of [mais, base]) {
      const prompt = assistant.buildMissionContext(m, 'e hoje?', '', []);
      assert.match(prompt, /- minimo diario: 3 cigarros/);
      assert.match(prompt, /a partir do mínimo combinado/);
    }
  });
});

describe('respostas sem IA na missão de parar', () => {
  test('nenhuma categoria, pergunta ou motivo cita o limite, «mínimo» ou «Feche»', () => {
    for (const category of CATEGORIAS) {
      for (const q of PERGUNTAS) {
        for (const reason of ['missing_api_key', 'ai_unavailable', 'daily_limit']) {
          const texto = assistant.buildLocalAssistantFallback({ ...parar, category }, checkins, q, { reason });
          semMetaDeConsumo(texto, `${category}/${q}/${reason}`);
          assert.ok(texto.endsWith(assistant.FALLBACK_STOP), `${category}/${q}: devia usar o texto de cuidado`);
        }
      }
      const livre = assistant.buildLocalAssistantFallback({ ...parar, category }, checkins, 'e hoje?', { freeDay: true });
      semMetaDeConsumo(livre, `${category}/dia livre`);
      assert.equal(livre, assistant.FALLBACK_STOP_FREE_DAY);
    }
  });

  test('caso negado: na missão de fazer mais, o reserva continua mandando fechar o mínimo', () => {
    assert.match(assistant.buildLocalAssistantFallback(mais, [], 'e agora?'), /Feche 3 cigarros na janela combinada/);
    assert.match(assistant.buildLocalAssistantFallback(mais, [], 'e agora?', { freeDay: true }), /o mínimo volta: 3 cigarros/);
  });
});

describe('mensagem do dia (vertice) na missão de parar', () => {
  test('nenhuma categoria cita o limite nem manda «fecha»', () => {
    for (const category of CATEGORIAS) {
      for (const recoveryNeeded of [false, true]) {
        const { body } = generateNotification({
          mode: 'solo', category, dayNumber: 5, streak: 2, userDoneToday: false, recoveryNeeded,
          stopMission: true, dailyMinimum: null, whyItMatters: 'respirar melhor'
        });
        semMetaDeConsumo(body, `vertice ${category}`);
      }
    }
  });

  test('a rota passa stopMission e esconde o limite quando a direção é «menos»', () => {
    const fonte = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'routes', 'vertice.js'), 'utf8');
    assert.match(fonte, /stopMission: mission\.direction === 'menos'/);
    assert.match(fonte, /dailyMinimum: mission\.direction === 'menos' \? null : mission\.daily_minimum/);
  });

  test('caso negado: fora da missão de parar, o hábito continua citando o mínimo', () => {
    const { body } = generateNotification({
      mode: 'solo', category: 'habito', dayNumber: 5, streak: 2, userDoneToday: false, recoveryNeeded: false,
      dailyMinimum: LIMITE, whyItMatters: 'respirar melhor'
    });
    assert.match(body, /3 cigarros/);
  });
});
