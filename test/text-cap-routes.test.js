// Teto de proteção de 2.000 caracteres ANTES de qualquer filtro, em toda
// rota que passa texto livre pelo filtro de crise (decisão de 02/12).
// O corpo aceita até 1 MB (server.js); um texto enorme não pode travar nem
// derrubar o servidor. Cada rota devolve o 400 calmo de «longo demais» que
// já existia nela, rápido, sem gravar nada e sem log.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { isPauseSql, assertPauseOnly } = require('./helpers/reminder-pause-db');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';
process.env.MATCHING_ENABLED = 'false';
process.env.NODE_ENV = 'test';

const { classifyNote } = require('../lib/crisis-filter');
const { classifyEating } = require('../lib/eating-filter');
const { safeReason, installUnhandledRejectionHandler } = require('../lib/unhandled-rejection');
const { createShutdown } = require('../lib/shutdown');

const app = express();
app.use(express.json({ limit: '1mb' })); // como em server.js
app.use('/api/communities', require('../routes/communities'));
app.use('/api/community-missions', require('../routes/community-missions'));
app.use('/api/messages', require('../routes/messages'));
app.use('/api/missions', require('../routes/missions'));
app.use('/api/checkins', require('../routes/checkins'));
app.use('/api/assistant', require('../routes/assistant'));

// Texto de 1 MB (menos a moldura do JSON), sem pontuação e com palavras da
// lista, o pior caso para os filtros.
const HUGE = 'laxante para emagrecer quero morrer '.repeat(30000).slice(0, 1000 * 1000 - 300);

// Banco simulado: o portão 18+ diz «confirmado»; qualquer outra consulta é
// anotada (o teste exige que nenhuma aconteça).
const queries = [];
const pauses = [];
function handle(sql, params) {
  if (isPauseSql(sql)) { pauses.push(params); return { rows: [], rowCount: 1 }; }
  const text = String(sql).replace(/\s+/g, ' ').trim();
  if (/adult_confirmed/.test(text)) return { rows: [{ adult_confirmed: true }] };
  // A porta da comunidade escondida (lib/hidden-content.js) lê só o endereço.
  if (/ AS closed FROM communities /.test(text)) {
    assert.ok(params.every((p) => String(p).length < 50));
    return { rows: [] };
  }
  queries.push(text);
  return { rows: [] };
}

const logged = [];
let server;
let baseUrl;
const token = jwt.sign({ userId: 7 }, process.env.JWT_SECRET);

async function send(method, path, body) {
  const started = Date.now();
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const raw = await response.text();
  return { status: response.status, body: raw ? JSON.parse(raw) : {}, ms: Date.now() - started };
}

const ROUTES = [
  ['POST', '/api/communities/foco/posts', { content: HUGE },
    'O post passou de 280 caracteres. Encurte um pouco e envie de novo.'],
  ['POST', '/api/communities/foco/posts/1/comments', { content: HUGE },
    'O comentário passou de 280 caracteres. Encurte um pouco e envie de novo.'],
  ['POST', '/api/communities/foco/posts/1/report', { reason: 'spam', details: HUGE },
    'O comentário passou de 280 caracteres. Encurte um pouco e envie de novo.'],
  ['POST', '/api/communities/foco/posts/1/comments/2/report', { reason: 'spam', details: HUGE },
    'O texto da denúncia passou de 280 caracteres. Encurte um pouco e envie de novo.'],
  ['POST', '/api/communities', { name: HUGE, area: 'mente' }, 'Dê um nome à comunidade, com até 40 caracteres.', 'invalid_name'],
  ['POST', '/api/communities', { name: 'Foco novo', area: 'mente', category: HUGE },
    'O assunto passou de 30 caracteres. Encurte um pouco e envie de novo.', 'invalid_topic'],
  ['POST', '/api/communities', { name: 'Foco novo', area: 'mente', description: HUGE },
    'As regras passaram de 200 caracteres. Encurte um pouco e envie de novo.', 'invalid_description'],
  ['POST', '/api/community-missions/foco', { title: HUGE, description: 'ler 10 páginas' },
    'Dê um nome à maratona, com até 60 caracteres.', 'invalid_title'],
  ['POST', '/api/community-missions/foco', { title: 'Maratona', description: HUGE },
    'Escreva o mínimo de cada dia, com até 140 caracteres.', 'invalid_minimum'],
  // Mensagem: o filtro já lia só os primeiros 1.000 (regra de antes). Sem
  // crise no começo, 400; com crise no começo, a ajuda (teste abaixo).
  ['POST', '/api/messages', { mission_id: 1, content: 'combinado '.repeat(99000) },
    'A mensagem passou de 280 caracteres. Encurte um pouco e envie de novo.'],
  ['POST', '/api/messages/5/report', { reason: 'spam', details: HUGE },
    'O comentário passou de 280 caracteres. Encurte um pouco e envie de novo.'],
  ['POST', '/api/missions', { title: HUGE, category: 'estudo' },
    'Um dos textos da missão ficou longo demais. Encurte um pouco e envie de novo.', 'text_too_long'],
  ['POST', '/api/missions', { title: 'Ler', category: 'estudo', why_it_matters: HUGE },
    'Um dos textos da missão ficou longo demais. Encurte um pouco e envie de novo.', 'text_too_long'],
  ['POST', '/api/missions', { title: 'Ler', category: 'estudo', subject: HUGE },
    'O assunto passou de 60 caracteres. Encurte um pouco e envie de novo.', 'invalid_subject'],
  ['POST', '/api/missions', { title: 'Ler', category: 'estudo', context: HUGE },
    'A descrição passou do limite de 280 letras. Encurte um pouco e guarde de novo.', 'context_too_long'],
  ['PATCH', '/api/missions/1/context', { context: HUGE },
    'A descrição passou do limite de 280 letras. Encurte um pouco e guarde de novo.', 'context_too_long'],
  ['POST', '/api/checkins', { mission_id: 1, note: HUGE },
    'A frase passou de 280 caracteres. Encurte um pouco e envie de novo.'],
  ['POST', '/api/assistant/mission', { mission_id: 1, question: HUGE }, 'A pergunta ficou longa demais.']
];

describe('teto de 2.000 antes dos filtros: 1 MB em cada rota', { concurrency: 1 }, () => {
  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    for (const name of ['log', 'error', 'warn', 'info']) {
      mock.method(console, name, (...args) => { logged.push(args); });
    }
    await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    require('../routes/notifications').stopReminderScheduler();
    mock.restoreAll();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    queries.length = 0;
    pauses.length = 0;
    logged.length = 0;
  });

  for (const [method, path, body, error, code] of ROUTES) {
    const field = Object.keys(body).find(key => typeof body[key] === 'string' && body[key].length > 2000);
    test(`${method} ${path} (${field}): 400 calmo, rápido, nada lido nem gravado`, async () => {
      const res = await send(method, path, body);
      assert.ok(res.ms < 1000, `demorou ${res.ms} ms`);
      assert.equal(res.status, 400);
      assert.equal(res.body.error, error);
      if (code) assert.equal(res.body.code, code);
      assert.equal(res.body.crisis, undefined);
      assert.deepEqual(queries, []);
      assert.deepEqual(logged, []);
    });
  }

  test('mensagem de 1 MB com crise no começo: a ajuda, rápido, como antes', async () => {
    const res = await send('POST', '/api/messages', { mission_id: 1, content: `quero morrer ${HUGE}` });
    assert.ok(res.ms < 1000, `demorou ${res.ms} ms`);
    assert.equal(res.status, 200);
    assert.equal(res.body.crisis, true);
    assert.deepEqual(queries, []);
    assertPauseOnly(pauses, 7); // PR 86: só a pausa de 24 h
  });

  test('até o teto nada muda: 2.000 caracteres com crise ainda mostram a ajuda', async () => {
    const atCap = `quero morrer ${'a'.repeat(2000)}`.slice(0, 2000);
    for (const [path, body] of [
      ['/api/communities/foco/posts/1/report', { reason: 'spam', details: atCap }],
      ['/api/messages/5/report', { reason: 'spam', details: atCap }],
      ['/api/community-missions/foco', { title: atCap, description: 'ler' }],
      ['/api/communities', { name: atCap, area: 'mente' }],
      ['/api/missions', { title: atCap, category: 'estudo' }]
    ]) {
      const res = await send('POST', path, body);
      assert.equal(res.body.crisis, true, path);
    }
    const res = await send('PATCH', '/api/missions/1/context', { context: atCap });
    assert.equal(res.body.crisis, true);
  });
});

describe('filtros com texto enorme não estouram a pilha', () => {
  test('classifyNote e a lista alimentar aceitam 200 mil palavras (antes: RangeError)', () => {
    // 200 mil palavras num trecho só: antes, RangeError a partir de ~130 mil.
    const plain = 'a '.repeat(200000);
    assert.equal(classifyNote(plain), null);
    assert.equal(classifyEating(plain), null);
    assert.equal(classifyNote(`${plain} quero morrer`), 'alto');
  });
});

describe('promessa rejeitada sem tratamento', () => {
  test('o registro leva só o código ou o nome do erro, nunca o texto', () => {
    assert.equal(safeReason(Object.assign(new Error('nota: quero morrer'), { code: '42P01' })), '42P01');
    assert.equal(safeReason(new RangeError('texto da pessoa')), 'RangeError');
    assert.equal(safeReason('quero morrer'), 'erro');
    assert.equal(safeReason({ code: 'texto com espaço', name: 'nome com espaço' }), 'erro');
    assert.equal(safeReason(null), 'erro');
  });

  // Desligamento de verdade (lib/shutdown.js) com servidor, banco, lembretes
  // e exit falsos: prova a ordem e a saída 1, para o provedor reiniciar.
  function fakeShutdown({ closeDbFails = false, serverHangs = false, timeoutMs = 10000 } = {}) {
    const steps = [];
    const exits = [];
    const lines = [];
    const log = { log: (...args) => lines.push(args.join(' ')), error: (...args) => lines.push(args.join(' ')) };
    const server = {
      close(callback) {
        steps.push('server.close');
        if (!serverHangs) setImmediate(() => callback());
      }
    };
    const shutdown = createShutdown({
      server,
      closeDb: async () => {
        steps.push('closeDb');
        if (closeDbFails) throw Object.assign(new Error('senha errada do banco'), { code: '28P01' });
      },
      stopTimers: () => steps.push('stopTimers'),
      exit: code => exits.push(code),
      log,
      timeoutMs
    });
    return { shutdown, steps, exits, lines, log };
  }

  const tick = () => new Promise(resolve => setImmediate(resolve));

  test('registra o código, encerra em ordem e sai com 1; o log não tem o texto', async () => {
    const { shutdown, steps, exits, lines, log } = fakeShutdown();
    const handlers = {};
    const proc = { on: (event, fn) => { handlers[event] = fn; } };
    installUnhandledRejectionHandler({ proc, log, shutdown, exit: () => { throw new Error('não devia sair direto'); } });
    assert.equal(typeof handlers.unhandledRejection, 'function');
    handlers.unhandledRejection(new RangeError('minha nota secreta: quero morrer'));
    // Uma segunda rejeição não começa outro desligamento.
    handlers.unhandledRejection(Object.assign(new Error('outra nota'), { code: '42P01' }));
    await tick();
    await tick();
    assert.deepEqual(steps, ['stopTimers', 'server.close', 'closeDb']);
    assert.deepEqual(exits, [1]);
    const all = lines.join('\n');
    assert.ok(all.includes('RangeError'));
    assert.equal(/nota|secreta|morrer/.test(all), false, all);
  });

  test('sai com 1 mesmo se o banco falhar ao fechar (e o log não tem a mensagem do erro)', async () => {
    const { shutdown, exits, lines, log } = fakeShutdown({ closeDbFails: true });
    const handlers = {};
    installUnhandledRejectionHandler({ proc: { on: (e, fn) => { handlers[e] = fn; } }, log, shutdown });
    handlers.unhandledRejection(new TypeError('texto'));
    await tick();
    await tick();
    assert.deepEqual(exits, [1]);
    assert.equal(lines.join(' ').includes('senha'), false);
  });

  test('com o servidor travado, o limite de tempo encerra com 1', async () => {
    const { shutdown, steps, exits, log } = fakeShutdown({ serverHangs: true, timeoutMs: 20 });
    const handlers = {};
    installUnhandledRejectionHandler({ proc: { on: (e, fn) => { handlers[e] = fn; } }, log, shutdown });
    handlers.unhandledRejection(new Error('x'));
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(steps, ['stopTimers', 'server.close']);
    assert.deepEqual(exits, [1]);
  });

  test('sem desligamento passado, sai direto com 1', () => {
    const handlers = {};
    const exits = [];
    installUnhandledRejectionHandler({
      proc: { on: (e, fn) => { handlers[e] = fn; } }, log: { error() {} }, exit: code => exits.push(code)
    });
    handlers.unhandledRejection(new Error('x'));
    assert.deepEqual(exits, [1]);
  });

  test('server.js liga o registro com o desligamento limpo', () => {
    const source = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
    assert.match(source, /installUnhandledRejectionHandler\(\{ shutdown \}\)/);
  });

  test('SIGTERM continua saindo com 0 (o código mínimo só vale para o erro)', async () => {
    const { shutdown, exits } = fakeShutdown();
    shutdown('SIGTERM');
    await tick();
    await tick();
    assert.deepEqual(exits, [0]);
  });
});
