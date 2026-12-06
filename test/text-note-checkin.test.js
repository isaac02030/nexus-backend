// Nota do check-in text_note: 3 palavras, 140 caracteres, e recusa de
// frase que não parece um relato. self_report e o dia difícil ficam como eram.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { NOTE_CONSENT_SQL, consentRows } = require('./helpers/note-consent-db');
const { noteLength } = require('../lib/note-limit');
const {
  TEXT_NOTE_MAX_CHARS,
  TEXT_NOTE_MIN_WORDS,
  TEXT_NOTE_TOO_SHORT_CODE,
  TEXT_NOTE_TOO_LONG_CODE,
  TEXT_NOTE_REPEATED_CODE,
  TEXT_NOTE_NOT_CONCRETE_CODE,
  TEXT_NOTE_SAME_AS_PREVIOUS_CODE,
  TEXT_NOTE_TOO_SHORT_MESSAGE,
  TEXT_NOTE_TOO_LONG_MESSAGE,
  TEXT_NOTE_REPEATED_MESSAGE,
  TEXT_NOTE_NOT_CONCRETE_MESSAGE,
  TEXT_NOTE_SAME_AS_PREVIOUS_MESSAGE,
  validateTextNote,
  sameTextNote
} = require('../lib/text-note');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const checkinsRouter = require('../routes/checkins');
const { errorHandler } = require('../lib/error-handler');
const { DIFFICULT_MINIMUM_MESSAGE } = require('../lib/difficult-days');

const app = express();
app.use(express.json());
app.use('/api/checkins', checkinsRouter);
app.use(errorHandler);

const db = { missions: new Map(), checkins: [] };

function resetDb() {
  db.missions.clear();
  db.checkins = [];
}

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function handle(sql, params = []) {
  const text = normalize(sql);
  if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text)) return { rows: [] };
  if (NOTE_CONSENT_SQL.test(text)) return consentRows(true);
  if (/FROM users/i.test(text)) return { rows: [{ reminder_time: null, timezone: null }] };
  if (/FROM mission_matches/i.test(text)) return { rows: [] };

  if (/^INSERT INTO checkins/i.test(text)) {
    const row = {
      id: db.checkins.length + 1,
      mission_id: Number(params[0]),
      user_id: Number(params[1]),
      day_number: Number(params[2]),
      completed: true,
      note: params[3],
      is_difficult: params[4] === true
    };
    db.checkins.push(row);
    return { rows: [{ ...row }] };
  }

  if (/^UPDATE/i.test(text)) return { rows: [], rowCount: 1 };

  if (/FROM missions/i.test(text)) {
    const mission = db.missions.get(Number(params[0]));
    if (!mission) return { rows: [] };
    if (params.length >= 2) {
      const who = Number(params[1]);
      const member = Number(mission.user_id) === who
        || (mission.partner_id != null && Number(mission.partner_id) === who);
      if (!member) return { rows: [] };
    }
    return { rows: [{ ...mission }] };
  }

  if (/SELECT note/i.test(text) && /day_number </i.test(text)) {
    const [missionId, userId, day] = params.map(Number);
    const rows = db.checkins
      .filter((row) => row.mission_id === missionId && row.user_id === userId && row.day_number < day && row.note)
      .sort((left, right) => right.day_number - left.day_number);
    return { rows: rows.slice(0, 1).map((row) => ({ note: row.note })) };
  }

  if (/SELECT completed/i.test(text)) {
    const row = db.checkins.find((item) => item.mission_id === Number(params[0])
      && item.user_id === Number(params[1])
      && item.day_number === Number(params[2]));
    return { rows: row ? [{ completed: true }] : [] };
  }

  if (/is_difficult = true/i.test(text)) return { rows: [] };
  if (/FROM checkins/i.test(text)) return { rows: [] };
  return { rows: [] };
}

function startedForDay(dayNumber) {
  const elapsed = (dayNumber - 1) * 24 * 60 * 60 * 1000 + 60 * 1000;
  return new Date(Date.now() - elapsed).toISOString();
}

function missionRow(extra = {}) {
  return {
    id: 10,
    user_id: 1,
    partner_id: null,
    status: 'active',
    mode: 'solo',
    proof_mode: 'text_note',
    started_at: new Date(Date.now() - 60 * 1000).toISOString(),
    duration_days: 30,
    user_score: 0,
    partner_score: 0,
    ...extra
  };
}

function phraseOfLength(target) {
  const chunks = [
    'li 10 páginas',
    'corri 3 km',
    'fiz 20 flexões',
    'estudei inglês 15 min',
    'depois li o capítulo',
    'e anotei uma frase nova',
    'no caderno de hoje',
    'com calma e foco',
    'antes do jantar em casa'
  ];
  let text = chunks[0];
  let index = 1;
  while (noteLength(text) < target && index < 40) {
    text += ` ${chunks[index % chunks.length]} ${index}`;
    index += 1;
  }
  const cut = [...text].slice(0, target).join('');
  return cut.endsWith(' ') ? `${cut.slice(0, -1)}x` : cut;
}

const VALID = [
  'li 10 páginas',
  'corri 3 km',
  'fiz 20 flexões',
  'estudei inglês 15 min'
];

describe('regra da nota text_note', () => {
  test('o mínimo é 3 palavras e o máximo é 140 caracteres reais', () => {
    assert.equal(TEXT_NOTE_MIN_WORDS, 3);
    assert.equal(TEXT_NOTE_MAX_CHARS, 140);
    assert.equal(noteLength('ã'), 1);
    assert.equal(noteLength('💪'), 1);
  });

  test('as frases curtas de verdade passam, com acento e número', () => {
    for (const phrase of VALID) {
      assert.equal(validateTextNote(phrase), null, phrase);
    }
    assert.equal(validateTextNote('  LI 10 PÁGINAS  '), null);
  });

  test('menos de 3 palavras recusa com código estável', () => {
    const result = validateTextNote('li páginas');
    assert.equal(result.code, TEXT_NOTE_TOO_SHORT_CODE);
    assert.equal(result.error, TEXT_NOTE_TOO_SHORT_MESSAGE);
    assert.equal(validateTextNote('').code, TEXT_NOTE_TOO_SHORT_CODE);
    assert.equal(validateTextNote('   ').code, TEXT_NOTE_TOO_SHORT_CODE);
  });

  test('letra repetida e trecho repetido recusam', () => {
    for (const junk of ['aaaaaaaa', 'kkkkkk', 'abcabcabc', 'aaa aaa aaa']) {
      const result = validateTextNote(junk);
      assert.equal(result.code, TEXT_NOTE_REPEATED_CODE, junk);
      assert.equal(result.error, TEXT_NOTE_REPEATED_MESSAGE);
    }
  });

  test('teclado sem palavra real recusa; cópia ignora só pontas e maiúsculas', () => {
    const mash = validateTextNote('asdf qwer zxcv');
    assert.equal(mash.code, TEXT_NOTE_NOT_CONCRETE_CODE);
    assert.equal(mash.error, TEXT_NOTE_NOT_CONCRETE_MESSAGE);
    assert.equal(validateTextNote('abc def ghi').code, TEXT_NOTE_NOT_CONCRETE_CODE);
    assert.equal(sameTextNote('  LI 10 Páginas  ', 'li 10 páginas'), true);
    assert.equal(sameTextNote('li  10 páginas', 'li 10 páginas'), false);
    assert.equal(sameTextNote('li 10 paginas', 'li 10 páginas'), false);
  });

  test('140 passa e 141 recusa', () => {
    const ok = phraseOfLength(140);
    const over = phraseOfLength(141);
    assert.equal(noteLength(ok), 140);
    assert.equal(noteLength(over), 141);
    assert.equal(validateTextNote(ok), null);
    assert.equal(validateTextNote(over).code, TEXT_NOTE_TOO_LONG_CODE);
    assert.equal(validateTextNote(over).error, TEXT_NOTE_TOO_LONG_MESSAGE);
  });
});

let server;
let baseUrl;

function tokenFor(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET);
}

async function post(body, { token = tokenFor(1) } = {}) {
  const response = await fetch(`${baseUrl}/api/checkins`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  const raw = await response.text();
  return { status: response.status, body: raw ? JSON.parse(raw) : {} };
}

describe('check-in text_note na rota', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({
      query: async (sql, params) => handle(sql, params),
      release() {}
    }));
    await new Promise((resolve) => {
      server = http.createServer(app).listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    resetDb();
    db.missions.set(10, missionRow());
  });

  test('frases válidas são aceitas e gravadas', async () => {
    for (const phrase of VALID) {
      resetDb();
      db.missions.set(10, missionRow());
      const res = await post({ mission_id: 10, note: phrase });
      assert.equal(res.status, 201, phrase);
      assert.equal(res.body.crisis, undefined);
      assert.equal(db.checkins.length, 1);
      assert.equal(db.checkins[0].note, phrase);
      assert.equal(db.checkins[0].is_difficult, false);
    }
  });

  test('cada lixo recusa com 400, código estável, e nada gravado', async () => {
    const cases = [
      ['aaaaaaaa', TEXT_NOTE_REPEATED_CODE, TEXT_NOTE_REPEATED_MESSAGE],
      ['kkkkkk', TEXT_NOTE_REPEATED_CODE, TEXT_NOTE_REPEATED_MESSAGE],
      ['abcabcabc', TEXT_NOTE_REPEATED_CODE, TEXT_NOTE_REPEATED_MESSAGE],
      ['asdf qwer zxcv', TEXT_NOTE_NOT_CONCRETE_CODE, TEXT_NOTE_NOT_CONCRETE_MESSAGE],
      ['li páginas', TEXT_NOTE_TOO_SHORT_CODE, TEXT_NOTE_TOO_SHORT_MESSAGE],
      [phraseOfLength(141), TEXT_NOTE_TOO_LONG_CODE, TEXT_NOTE_TOO_LONG_MESSAGE]
    ];
    for (const [note, code, error] of cases) {
      resetDb();
      db.missions.set(10, missionRow());
      const res = await post({ mission_id: 10, note });
      assert.equal(res.status, 400, note);
      assert.equal(res.body.code, code, note);
      assert.equal(res.body.error, error, note);
      assert.equal(db.checkins.length, 0, note);
    }
  });

  test('140 caracteres passam', async () => {
    const note = phraseOfLength(140);
    const res = await post({ mission_id: 10, note });
    assert.equal(res.status, 201);
    assert.equal(noteLength(db.checkins[0].note), 140);
  });

  test('cópia de ontem recusa; texto diferente passa; espaço no meio não é cópia', async () => {
    db.missions.set(10, missionRow({ started_at: startedForDay(2) }));
    db.checkins.push({
      id: 1,
      mission_id: 10,
      user_id: 1,
      day_number: 1,
      completed: true,
      note: '  LI 10 Páginas  ',
      is_difficult: false
    });

    const copied = await post({ mission_id: 10, note: 'li 10 páginas' });
    assert.equal(copied.status, 400);
    assert.equal(copied.body.code, TEXT_NOTE_SAME_AS_PREVIOUS_CODE);
    assert.equal(copied.body.error, TEXT_NOTE_SAME_AS_PREVIOUS_MESSAGE);
    assert.equal(copied.body.note, undefined);
    assert.equal(db.checkins.length, 1);

    const spaced = await post({ mission_id: 10, note: 'li  10 páginas' });
    assert.equal(spaced.status, 201);
    assert.equal(db.checkins.at(-1).note, 'li  10 páginas');

    resetDb();
    db.missions.set(10, missionRow({ started_at: startedForDay(2) }));
    db.checkins.push({
      id: 1, mission_id: 10, user_id: 1, day_number: 1, completed: true,
      note: 'li 10 páginas', is_difficult: false
    });
    const other = await post({ mission_id: 10, note: 'corri 3 km' });
    assert.equal(other.status, 201);
    assert.equal(db.checkins.at(-1).note, 'corri 3 km');
  });

  test('a nota do par não conta como a de ontem', async () => {
    db.missions.set(10, missionRow({ partner_id: 2, started_at: startedForDay(2) }));
    db.checkins.push({
      id: 1, mission_id: 10, user_id: 2, day_number: 1, completed: true,
      note: 'corri 3 km', is_difficult: false
    });
    const res = await post({ mission_id: 10, note: 'corri 3 km' });
    assert.equal(res.status, 201);
  });

  test('missão self_report antiga aceita nota curta, lixo e cópia, como antes', async () => {
    db.missions.set(10, missionRow({ proof_mode: 'self_report', started_at: startedForDay(2) }));
    db.checkins.push({
      id: 1, mission_id: 10, user_id: 1, day_number: 1, completed: true,
      note: 'ok', is_difficult: false
    });
    for (const note of ['ok', 'aaaaaaaa', 'a'.repeat(141), 'ok']) {
      const res = await post({ mission_id: 10, note });
      assert.equal(res.status, 201, note);
      assert.equal(res.body.code, undefined);
    }
    const tooLong = await post({ mission_id: 10, note: 'a'.repeat(281) });
    assert.equal(tooLong.status, 400);
    assert.match(tooLong.body.error, /280 caracteres/);
    assert.equal(tooLong.body.code, undefined);
  });

  test('dia difícil de text_note não pede a frase nova', async () => {
    const without = await post({ mission_id: 10, difficult: true, minimum_done: true });
    assert.equal(without.status, 201);
    assert.equal(without.body.checkin.is_difficult, true);
    assert.equal(without.body.checkin.difficult, true);
    assert.equal(without.body.checkin.note, null);

    resetDb();
    db.missions.set(10, missionRow());
    const junk = await post({
      mission_id: 10,
      difficult: true,
      minimum_done: true,
      note: 'aaaaaaaa'
    });
    assert.equal(junk.status, 201);
    assert.equal(junk.body.checkin.is_difficult, true);
    assert.equal(db.checkins[0].note, 'aaaaaaaa');

    const missing = await post({ mission_id: 10, difficult: true, note: 'li 10 páginas' });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, DIFFICULT_MINIMUM_MESSAGE);
  });

  test('workout_proof continua com o mínimo antigo de 8, sem o código novo', async () => {
    db.missions.set(10, missionRow({ proof_mode: 'workout_proof' }));
    const short = await post({ mission_id: 10, note: 'curta' });
    assert.equal(short.status, 400);
    assert.equal(short.body.error, 'Esta missao exige uma prova curta antes do check-in.');
    assert.equal(short.body.code, undefined);
    assert.equal(db.checkins.length, 0);
  });
});
