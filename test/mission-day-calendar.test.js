// Dia da missão pelo calendário. Datas fixas. O relógio entra como argumento.
const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateRecoveryState } = require('../lib/recovery-state');
const { currentStreak, missionDayContextFor, splitDoneDays } = require('../lib/mission-days');
const {
  DEFAULT_MISSION_TIME_ZONE,
  deviceTimezoneFromRequest,
  getLegacyMissionDayNumber,
  getMissionDayNumber,
  isMissionDayOpen,
  zoneForMissionDay
} = require('../lib/reminder-schedule');
const { POINTS_PER_DAY, rivalPoints } = require('../lib/rival-points');

const LISBON = 'Europe/Lisbon';
const SAO_PAULO = 'America/Sao_Paulo';

function ctx(started, now, stored = null, device = null) {
  return missionDayContextFor(
    { started_at: started, mission_weekdays: null },
    null,
    stored,
    new Date(now),
    device
  );
}

test('fuso: aparelho vence o gravado; inválido e vazio caem no seguinte', () => {
  assert.equal(zoneForMissionDay(SAO_PAULO, LISBON), SAO_PAULO);
  assert.equal(zoneForMissionDay('  america/sao_paulo ', LISBON), SAO_PAULO);
  assert.equal(zoneForMissionDay('Foo/Bar', LISBON), LISBON);
  assert.equal(zoneForMissionDay('', LISBON), LISBON);
  assert.equal(zoneForMissionDay(null, LISBON), LISBON);
  assert.equal(zoneForMissionDay('Foo/Bar', null), DEFAULT_MISSION_TIME_ZONE);
  assert.equal(zoneForMissionDay(null, '   '), DEFAULT_MISSION_TIME_ZONE);
  assert.equal(zoneForMissionDay(null, null), 'Europe/Lisbon');
  assert.equal(deviceTimezoneFromRequest({ get: () => 'Foo/Bar' }), null);
  assert.equal(deviceTimezoneFromRequest({ get: () => '' }), null);
  assert.equal(deviceTimezoneFromRequest({ get: () => SAO_PAULO }), SAO_PAULO);
  assert.equal(deviceTimezoneFromRequest(null), null);
});

test('missão começada à noite: manhã seguinte é Dia 2, dois dias depois é Dia 3', () => {
  for (const hora of ['2026-12-07T21:00:00.000Z', '2026-12-07T23:30:00.000Z']) {
    const manha = ctx(hora, '2026-12-08T09:00:00.000Z');
    const depois = ctx(hora, '2026-12-09T09:00:00.000Z');
    assert.equal(manha.dayNumber, 2, hora);
    assert.equal(manha.localDate, '2026-12-08');
    assert.equal(depois.dayNumber, 3, hora);
    assert.equal(depois.localDate, '2026-12-09');
    // O bloco de 24 h ainda estaria no dia anterior de manhã.
    assert.equal(getLegacyMissionDayNumber(hora, '2026-12-08T09:00:00.000Z'), 1);
    assert.equal(getLegacyMissionDayNumber(hora, '2026-12-09T09:00:00.000Z'), 2);
  }
});

test('a meia-noite no fuso da pessoa abre o dia seguinte', () => {
  const started = '2026-12-07T21:00:00.000Z';
  const antes = ctx(started, '2026-12-08T23:59:00.000Z');
  const depois = ctx(started, '2026-12-09T00:00:00.000Z');
  assert.equal(antes.dayNumber, 2);
  assert.equal(antes.localDate, '2026-12-08');
  assert.equal(depois.dayNumber, 3);
  assert.equal(depois.localDate, '2026-12-09');
});

test('horário de verão em Lisboa não pula nem repete o dia', () => {
  // 2026-03-29: 01:00 vira 02:00. O dia muda à meia-noite, não na hora que some.
  const primavera = '2026-03-28T21:00:00.000Z';
  assert.equal(ctx(primavera, '2026-03-28T23:30:00.000Z').dayNumber, 1);
  assert.equal(ctx(primavera, '2026-03-29T00:30:00.000Z').dayNumber, 2);
  assert.equal(ctx(primavera, '2026-03-29T08:00:00.000Z').dayNumber, 2);
  assert.equal(ctx(primavera, '2026-03-29T08:00:00.000Z').localDate, '2026-03-29');
  assert.equal(ctx(primavera, '2026-03-30T08:00:00.000Z').dayNumber, 3);

  // 2026-10-25: 02:00 volta para 01:00. A hora repetida continua no mesmo dia.
  const outono = '2026-10-24T20:00:00.000Z';
  assert.equal(ctx(outono, '2026-10-24T22:30:00.000Z').dayNumber, 1);
  assert.equal(ctx(outono, '2026-10-24T23:30:00.000Z').localDate, '2026-10-25');
  assert.equal(ctx(outono, '2026-10-25T00:30:00.000Z').dayNumber, 2);
  assert.equal(ctx(outono, '2026-10-25T09:00:00.000Z').dayNumber, 2);
  assert.equal(ctx(outono, '2026-10-25T00:30:00.000Z').localDate, ctx(outono, '2026-10-25T09:00:00.000Z').localDate);
});

test('São Paulo contra Lisboa, e quem já escolheu horário não muda sem cabeçalho', () => {
  const started = '2026-11-01T15:00:00.000Z';
  const now = '2026-11-08T02:30:00.000Z';
  const aparelho = ctx(started, now, LISBON, SAO_PAULO);
  const gravado = ctx(started, now, SAO_PAULO, null);
  const lisboa = ctx(started, now, LISBON, null);
  const semNada = ctx(started, now, null, null);
  assert.equal(aparelho.dayNumber, 7);
  assert.equal(aparelho.localDate, '2026-11-07');
  assert.equal(gravado.dayNumber, getMissionDayNumber(started, now, SAO_PAULO));
  assert.equal(gravado.dayNumber, 7);
  assert.equal(lisboa.dayNumber, 8);
  assert.equal(semNada.dayNumber, 8);
  assert.equal(semNada.zone, LISBON);
  assert.notEqual(aparelho.dayNumber, lisboa.dayNumber);
});

test('casos negados: futuro, dia acima de 30, fuso vazio não quebra', () => {
  const futuro = ctx('2026-12-10T21:00:00.000Z', '2026-12-09T09:00:00.000Z');
  assert.equal(futuro.dayNumber, 0);
  assert.equal(isMissionDayOpen(futuro.dayNumber, 30), false);

  const dia31 = ctx('2026-11-01T21:00:00.000Z', '2026-12-01T09:00:00.000Z');
  assert.equal(dia31.dayNumber, 31);
  assert.equal(isMissionDayOpen(dia31.dayNumber, 30), false);
  assert.equal(isMissionDayOpen(30, 30), true);

  const vazio = ctx('2026-12-07T21:00:00.000Z', '2026-12-09T09:00:00.000Z', '', '   ');
  assert.equal(vazio.dayNumber, 3);
  assert.equal(vazio.zone, LISBON);
});

test('o dia que surge na troca não vira falta, e hoje não fica feito', () => {
  const started = '2026-12-07T21:00:00.000Z';
  const quarta = '2026-12-09T09:00:00.000Z';
  const quinta = '2026-12-10T09:00:00.000Z';
  const hoje = ctx(started, quarta);
  assert.equal(hoje.dayNumber, 3);
  assert.equal(getLegacyMissionDayNumber(started, quarta), 2);

  // Registro da manhã de quarta, guardado no número antigo (Dia 2).
  const linha = {
    day_number: 2,
    completed: true,
    created_at: quarta
  };
  const naHora = splitDoneDays([linha], started, LISBON, hoje.dayNumber);
  assert.equal(naHora.stored.has(3), false);
  assert.equal(naHora.stored.has(2), true);
  const faltaNaHora = calculateRecoveryState(naHora.forMisses, hoje.dayNumber);
  assert.equal(faltaNaHora.missed_days_before_today, 0);
  assert.equal(naHora.forMisses.has(3), false, 'created_at de hoje não marca today_done');

  const amanha = ctx(started, quinta);
  assert.equal(amanha.dayNumber, 4);
  const noDiaSeguinte = splitDoneDays([linha], started, LISBON, amanha.dayNumber);
  assert.equal(noDiaSeguinte.stored.has(4), false);
  assert.equal(noDiaSeguinte.forMisses.has(3), true);
  const faltas = calculateRecoveryState(noDiaSeguinte.forMisses, amanha.dayNumber);
  assert.equal(faltas.missed_days_before_today, 0);
  assert.equal(faltas.missed_yesterday, false);
  assert.equal(faltas.recovery_needed, false);
  // Sem a ponte, o Dia 3 seria falta.
  const semPonte = calculateRecoveryState(noDiaSeguinte.stored, amanha.dayNumber);
  assert.equal(semPonte.missed_days_before_today, 1);

  const comHoje = splitDoneDays([
    linha,
    { day_number: 4, completed: true, created_at: quinta }
  ], started, LISBON, amanha.dayNumber);
  assert.equal(comHoje.stored.has(4), true);
  assert.equal(currentStreak(comHoje.forMisses, amanha.dayNumber), 3);
  assert.equal(currentStreak(comHoje.stored, amanha.dayNumber), 1);
  assert.equal(rivalPoints([linha, { day_number: 4, completed: true }]), POINTS_PER_DAY * 2);
  assert.equal(rivalPoints([linha]), POINTS_PER_DAY);
});

test('fim dos 30 dias: o dia 30 coberto por created_at não é falta, e o 31 já fechou', () => {
  const started = '2026-11-01T21:00:00.000Z';
  const manhaDo30 = '2026-11-30T09:00:00.000Z';
  const diaSeguinte = '2026-12-01T09:00:00.000Z';
  assert.equal(ctx(started, manhaDo30).dayNumber, 30);
  assert.equal(isMissionDayOpen(30, 30), true);
  assert.equal(ctx(started, diaSeguinte).dayNumber, 31);
  assert.equal(getLegacyMissionDayNumber(started, '2026-12-01T09:00:00.000Z'), 30);

  const registro = { day_number: 29, completed: true, created_at: manhaDo30 };
  const leitura = splitDoneDays([registro], started, LISBON, 31);
  assert.equal(leitura.stored.has(31), false);
  assert.equal(leitura.forMisses.has(30), true);
  const faltas = calculateRecoveryState(leitura.forMisses, 31);
  assert.equal(faltas.missed_days_before_today, 0);
  assert.equal(rivalPoints([registro]), POINTS_PER_DAY);
});
