// Pausa de 24 h cala TODOS os avisos (Isaac, 22/12, PR 86): a checagem fica
// em sendNotification, por onde passam lembretes, mensagem do par, troca de
// missão e novidades. Banco simulado (nunca banco real).
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const webpush = require('web-push');
const { Pool } = require('pg');
const { withAuthDb } = require('./helpers/auth-db');
const { isPauseReadSql } = require('./helpers/reminder-pause-db');

const pausas = new Map();
const pushes = [];
const logs = [];
let falhaLeitura = null; // código do erro ao ler a pausa, ou null

function handle(sql, params = []) {
  const text = String(sql).replace(/\s+/g, ' ').trim();
  if (isPauseReadSql(text)) {
    if (falhaLeitura) throw Object.assign(new Error('falha simulada ao ler a pausa'), { code: falhaLeitura });
    return { rows: [{ pausado_ate: pausas.get(Number(params[0])) || null }] };
  }
  if (/FROM push_subscriptions ps JOIN users u/.test(text)) {
    return { rows: [{ endpoint: `https://push.example.test/${params[0]}`, p256dh: 'k', auth: 'a' }] };
  }
  throw new Error(`SQL inesperada no teste: ${text}`);
}

// Os três tipos de aviso fora do agendador, como os chamadores os mandam.
const TIPOS = [
  { nome: 'mensagem do par (routes/messages.js)', kind: 'messages' },
  { nome: 'troca de missão (routes/missions.js)', kind: 'mission' },
  { nome: 'novidades (routes/vertice.js)', kind: 'news' }
];

const futuro = () => new Date(Date.now() + 3600 * 1000).toISOString();
const passado = () => new Date(Date.now() - 60 * 1000).toISOString();

let sendNotification;

describe('pausa cala todos os avisos (sendNotification)', { concurrency: 1 }, () => {
  before(() => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    mock.method(webpush, 'sendNotification', async (subscription) => { pushes.push(subscription.endpoint); return {}; });
    for (const m of ['log', 'info', 'warn', 'error', 'debug']) mock.method(console, m, (...a) => logs.push(a.join(' ')));
    ({ sendNotification } = require('../routes/notifications'));
  });

  after(() => {
    require('../routes/notifications').stopReminderScheduler();
    mock.restoreAll();
  });

  beforeEach(() => {
    pausas.clear();
    pushes.length = 0;
    logs.length = 0;
    falhaLeitura = null;
  });

  for (const tipo of TIPOS) {
    test(`fora da pausa: ${tipo.nome} sai`, async () => {
      assert.equal(await sendNotification(2, 't', 'b', undefined, { kind: tipo.kind }), 1);
      assert.deepEqual(pushes, ['https://push.example.test/2']);
    });

    test(`negado: em pausa, ${tipo.nome} não sai`, async () => {
      pausas.set(2, futuro());
      assert.equal(await sendNotification(2, 't', 'b', undefined, { kind: tipo.kind }), 0);
      assert.deepEqual(pushes, []);
    });

    test(`pausa vencida: ${tipo.nome} volta`, async () => {
      pausas.set(2, passado());
      assert.equal(await sendNotification(2, 't', 'b', undefined, { kind: tipo.kind }), 1);
    });

    test(`a pausa de um não cala o outro da dupla (${tipo.nome})`, async () => {
      pausas.set(1, futuro());
      await sendNotification(1, 't', 'b', undefined, { kind: tipo.kind });
      await sendNotification(2, 't', 'b', undefined, { kind: tipo.kind });
      assert.deepEqual(pushes, ['https://push.example.test/2']);
    });
  }

  test('antes da 027 (coluna ausente, 42703): sem pausa, o aviso sai', async () => {
    falhaLeitura = '42703';
    assert.equal(await sendNotification(2, 't', 'b', undefined, { kind: 'messages' }), 1);
  });

  test('negado: outro erro ao ler a pausa = silêncio, sem log', async () => {
    for (const code of ['57014', 'ECONNRESET', 'sem-codigo']) {
      falhaLeitura = code;
      assert.equal(await sendNotification(2, 't', 'b', undefined, { kind: 'news' }), 0);
    }
    assert.deepEqual(pushes, []);
    assert.deepEqual(logs, []);
  });

  test('nenhum outro arquivo manda push direto (tudo passa por sendNotification)', () => {
    const raiz = path.join(__dirname, '..');
    const arquivos = [];
    for (const pasta of ['routes', 'lib']) {
      for (const nome of fs.readdirSync(path.join(raiz, pasta))) {
        if (nome.endsWith('.js')) arquivos.push(path.join(pasta, nome));
      }
    }
    for (const solto of ['server.js', 'vertice.js']) if (fs.existsSync(path.join(raiz, solto))) arquivos.push(solto);
    const comWebpush = arquivos.filter((f) => /require\(['"]web-push['"]\)/.test(fs.readFileSync(path.join(raiz, f), 'utf8')));
    assert.deepEqual(comWebpush, [path.join('routes', 'notifications.js')]);
  });
});
