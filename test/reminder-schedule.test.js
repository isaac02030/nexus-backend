const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BOTH_REQUIRED_MESSAGE,
  REMINDER_TIME_MESSAGE,
  TIMEZONE_MESSAGE,
  getDueReminders,
  getLegacyMissionDayNumber,
  getMissionDayNumber,
  getReminderSlots,
  isMissionDayOpen,
  resolveReminderSettings,
  validateReminderPayload
} = require('../lib/reminder-schedule');

function dueSlots(options) {
  const due = getDueReminders({
    hasActiveMission: true,
    checkedInToday: false,
    alreadySent: [],
    ...options
  });

  for (const item of due) {
    assert.equal(item.countsTowardChatLimit, false);
  }

  return due;
}

test('valida HH:MM e fuso IANA', () => {
  const ok = validateReminderPayload({
    reminder_time: ' 09:05 ',
    timezone: ' utc '
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, { reminder_time: '09:05', timezone: 'UTC' });

  assert.equal(validateReminderPayload({
    reminder_time: '00:00',
    timezone: 'America/Sao_Paulo'
  }).ok, true);
  assert.equal(validateReminderPayload({
    reminder_time: '23:59',
    timezone: 'Europe/Lisbon'
  }).ok, true);

  assert.equal(validateReminderPayload({}).error, BOTH_REQUIRED_MESSAGE);
  assert.equal(validateReminderPayload(null).error, BOTH_REQUIRED_MESSAGE);
  assert.equal(
    validateReminderPayload({ reminder_time: '24:00', timezone: 'UTC' }).error,
    REMINDER_TIME_MESSAGE
  );
  assert.equal(
    validateReminderPayload({ reminder_time: '9:00', timezone: 'UTC' }).error,
    REMINDER_TIME_MESSAGE
  );
  assert.equal(
    validateReminderPayload({ reminder_time: '23:60', timezone: 'UTC' }).error,
    REMINDER_TIME_MESSAGE
  );
  assert.equal(
    validateReminderPayload({ reminder_time: '09:05:00', timezone: 'UTC' }).error,
    REMINDER_TIME_MESSAGE
  );
  assert.equal(
    validateReminderPayload({ reminder_time: 900, timezone: 'UTC' }).error,
    REMINDER_TIME_MESSAGE
  );
  assert.equal(
    validateReminderPayload({ reminder_time: '12:00', timezone: 'Foo/Bar' }).error,
    TIMEZONE_MESSAGE
  );
  assert.equal(
    validateReminderPayload({ reminder_time: '12:00', timezone: 'America/Sao Paulo' }).error,
    TIMEZONE_MESSAGE
  );
});

test('extras ficam entre 09:00 e 21:30, a pelo menos 2h do principal', () => {
  const table = {
    '07:00': { midday: '13:00', evening: '20:30' },
    '09:00': { midday: '13:00', evening: '20:30' },
    '13:00': { midday: '15:00', evening: '20:30' },
    '20:00': { midday: '13:00', evening: '18:00' },
    '22:30': { midday: '13:00', evening: '20:30' }
  };

  for (const [main, expected] of Object.entries(table)) {
    assert.deepEqual(getReminderSlots(main), [
      { slot: 'main', at: main, onlyWithoutCheckin: false },
      { slot: 'extra_midday', at: expected.midday, onlyWithoutCheckin: true },
      { slot: 'extra_evening', at: expected.evening, onlyWithoutCheckin: true }
    ]);
  }
});

test('o lembrete principal sai mesmo quando o check-in de hoje ja existe', () => {
  const due = dueSlots({
    now: '2026-11-18T09:10:00Z',
    reminderTime: '09:00',
    timezone: 'Europe/Lisbon',
    checkedInToday: true
  });

  assert.equal(due.length, 1);
  assert.equal(due[0].slot, 'main');
  assert.equal(due[0].at, '09:00');
  assert.equal(due[0].localDate, '2026-11-18');
  assert.equal(due[0].legacy, false);
});

test('os extras ficam de fora depois do check-in e saem quando ele falta', () => {
  const instant = '2026-11-18T16:10:00Z';
  const base = {
    now: instant,
    reminderTime: '09:00',
    timezone: 'America/Sao_Paulo'
  };

  const pending = dueSlots(base);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].slot, 'extra_midday');
  assert.equal(pending[0].at, '13:00');
  assert.equal(pending[0].localDate, '2026-11-18');

  const done = dueSlots({ ...base, checkedInToday: true });
  assert.deepEqual(done, []);

  const lisbon = dueSlots({ ...base, timezone: 'Europe/Lisbon' });
  assert.deepEqual(lisbon, []);
});

test('o mesmo instante respeita Europe/Lisbon e America/Sao_Paulo', () => {
  const morning = '2026-11-18T09:10:00Z';

  const lisbon = dueSlots({
    now: morning,
    reminderTime: '09:00',
    timezone: 'Europe/Lisbon'
  });
  const paulo = dueSlots({
    now: morning,
    reminderTime: '09:00',
    timezone: 'America/Sao_Paulo'
  });

  assert.equal(lisbon.length, 1);
  assert.equal(lisbon[0].slot, 'main');
  assert.equal(lisbon[0].localDate, '2026-11-18');
  assert.deepEqual(paulo, []);

  const aroundMidnight = '2026-11-18T02:30:00Z';
  const lisbonNight = dueSlots({
    now: aroundMidnight,
    reminderTime: '23:00',
    timezone: 'Europe/Lisbon',
    checkedInToday: true
  });
  const pauloNight = dueSlots({
    now: aroundMidnight,
    reminderTime: '23:00',
    timezone: 'America/Sao_Paulo',
    checkedInToday: true
  });

  assert.deepEqual(lisbonNight, []);
  assert.equal(pauloNight.length, 1);
  assert.equal(pauloNight[0].slot, 'main');
  assert.equal(pauloNight[0].at, '23:00');
  assert.equal(pauloNight[0].localDate, '2026-11-17');
});

test('a janela do slot dura 60 minutos e nao repete envio', () => {
  const open = dueSlots({
    now: '2026-11-18T09:59:00Z',
    reminderTime: '09:00',
    timezone: 'UTC'
  });
  const closed = dueSlots({
    now: '2026-11-18T10:00:00Z',
    reminderTime: '09:00',
    timezone: 'UTC'
  });
  const repeated = dueSlots({
    now: '2026-11-18T09:10:00Z',
    reminderTime: '09:00',
    timezone: 'UTC',
    alreadySent: ['main']
  });

  assert.equal(open[0].slot, 'main');
  assert.deepEqual(closed, []);
  assert.deepEqual(repeated, []);
});

test('sem missao ativa nao ha lembrete', () => {
  const due = dueSlots({
    now: '2026-11-18T09:10:00Z',
    reminderTime: '09:00',
    timezone: 'Europe/Lisbon',
    hasActiveMission: false
  });
  assert.deepEqual(due, []);
});

test('sem reminder_time e sem fuso o comportamento antigo permanece', () => {
  function legacy(hour, extra = {}) {
    return dueSlots({
      now: new Date(2026, 10, 18, hour, 10, 0),
      reminderTime: null,
      timezone: extra.timezone || null,
      ...extra
    });
  }

  assert.equal(legacy(13)[0].slot, 'midday_nudge');
  assert.equal(legacy(13, { missedYesterday: true })[0].slot, 'midday_recovery');
  assert.equal(legacy(20)[0].slot, 'evening_nudge');
  assert.equal(legacy(20, { missedYesterday: true })[0].slot, 'evening_recovery');
  assert.deepEqual(legacy(10), []);
  assert.deepEqual(legacy(15), []);
  assert.deepEqual(legacy(22), []);
  assert.deepEqual(legacy(13, { checkedInToday: true }), []);
  assert.deepEqual(legacy(13, { alreadySent: ['midday_nudge'] }), []);
  assert.equal(legacy(13)[0].legacy, true);
  assert.equal(legacy(13)[0].countsTowardChatLimit, false);
});

test('horario escolhido invalido nao volta para a janela antiga', () => {
  /* N1 (21/12): fuso sem horario vai ao modo da regra; sem fuso fica no legado. */
  assert.deepEqual(resolveReminderSettings(null, 'Europe/Lisbon'), { mode: 'regra', zone: 'Europe/Lisbon' });
  assert.deepEqual(resolveReminderSettings(null, null), { mode: 'legacy' });
  assert.deepEqual(resolveReminderSettings('09:05:00', ' Europe/Lisbon '), {
    mode: 'chosen',
    clock: '09:05',
    zone: 'Europe/Lisbon'
  });
  assert.deepEqual(resolveReminderSettings('09:05', 'Foo/Bar'), { mode: 'invalid' });

  const due = dueSlots({
    now: new Date(2026, 10, 18, 13, 0, 0),
    reminderTime: 'not-a-time',
    timezone: 'Europe/Lisbon'
  });
  assert.deepEqual(due, []);
});

test('perto da meia-noite o dia da missao segue o fuso da pessoa', () => {
  const started = '2026-11-01T15:00:00.000Z';
  const now = '2026-11-08T02:30:00.000Z';

  assert.equal(getMissionDayNumber(started, now, 'America/Sao_Paulo'), 7);
  assert.equal(getMissionDayNumber(started, now, 'Europe/Lisbon'), 8);
  assert.equal(getMissionDayNumber(started, now, 'Asia/Tokyo'), 7);

  assert.equal(isMissionDayOpen(getMissionDayNumber(started, now, 'America/Sao_Paulo'), 7), true);
  assert.equal(isMissionDayOpen(getMissionDayNumber(started, now, 'Europe/Lisbon'), 7), false);
  assert.equal(isMissionDayOpen(getMissionDayNumber(started, now, 'Asia/Tokyo'), 7), true);
});

test('o ultimo dia ainda vale no fuso da pessoa e acaba na meia-noite local', () => {
  const started = '2026-11-01T15:00:00.000Z';
  const stillLastNight = '2026-11-08T02:30:00.000Z';
  const justAfterLocalMidnight = '2026-11-08T03:30:00.000Z';

  assert.equal(getMissionDayNumber(started, stillLastNight, 'America/Sao_Paulo'), 7);
  assert.equal(isMissionDayOpen(7, 7), true);

  assert.equal(getMissionDayNumber(started, justAfterLocalMidnight, 'America/Sao_Paulo'), 8);
  assert.equal(isMissionDayOpen(
    getMissionDayNumber(started, justAfterLocalMidnight, 'America/Sao_Paulo'),
    7
  ), false);

  assert.equal(getMissionDayNumber(started, justAfterLocalMidnight, 'Asia/Tokyo'), 7);
  assert.equal(isMissionDayOpen(
    getMissionDayNumber(started, justAfterLocalMidnight, 'Asia/Tokyo'),
    7
  ), true);

  const serverDay = getLegacyMissionDayNumber(started, justAfterLocalMidnight);
  assert.equal(serverDay, 7);
  assert.notEqual(
    getMissionDayNumber(started, justAfterLocalMidnight, 'America/Sao_Paulo'),
    serverDay
  );
});
