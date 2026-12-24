// /health: 200 com o banco bem, 503 com o banco fora ou lento, sem vazar
// nada e sem virar enxurrada de consultas. Banco simulado; sem segredo real.
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const { describe, test, mock, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { setTimeout: esperar } = require('node:timers/promises');
const express = require('express');
const { db } = require('../lib/db');
const { createHealthCheck, healthHandler } = require('../lib/health');
const app = require('../server');
const { stopReminderScheduler } = require('../routes/notifications');

function subir(alvo) {
  return new Promise((r) => { const s = http.createServer(alvo).listen(0, '127.0.0.1', () => r(s)); });
}
const fechar = (s) => new Promise((r) => { s.close(r); s.closeAllConnections(); });

// http puro: o fetch pode mexer nos cabeçalhos de cache.
function pedir(server, { method = 'GET', path = '/health', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers }, (res) => {
      let corpo = '';
      res.on('data', (c) => { corpo += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, corpo }));
    });
    req.on('error', reject);
    req.end();
  });
}

// Servidor só com /health, com relógio e banco na mão do teste.
async function montar(t, query, extra = {}) {
  const relogio = { agora: 0 };
  const consulta = mock.fn(query);
  const a = express();
  a.get('/health', healthHandler(createHealthCheck({ query: consulta, now: () => relogio.agora, timeoutMs: 40, keepMs: 5000, ...extra })));
  const server = await subir(a);
  t.after(() => fechar(server));
  return { server, relogio, consulta };
}

const erroComSegredo = () => Object.assign(
  new Error('connect ECONNREFUSED banco.interno:5432 usuario=nexus_app'), { code: 'ECONNREFUSED', address: '10.0.0.9' }
);

function conferirMinimo(r, ok) {
  assert.equal(r.status, ok ? 200 : 503);
  assert.equal(r.corpo, ok ? '{"ok":true}' : '{"ok":false}');
  assert.equal(r.headers['cache-control'], 'no-store');
  // Lista fechada: nenhum cabeçalho a mais, nem do Express.
  assert.deepEqual(Object.keys(r.headers).filter((h) => !['date', 'connection', 'keep-alive', 'content-length', 'transfer-encoding'].includes(h)).sort(),
    ['cache-control', 'content-type']);
}

describe('/health no servidor de verdade (banco simulado)', { concurrency: 1 }, () => {
  let server;
  let consulta;
  before(async () => {
    consulta = mock.method(db, 'query', async () => ({ rows: [{ '?column?': 1 }] }));
    server = await subir(app);
  });
  after(async () => { stopReminderScheduler(); mock.restoreAll(); await fechar(server); });

  test('banco bem: 200 só com ok, sem login, por GET e HEAD, com uma consulta só', async () => {
    conferirMinimo(await pedir(server), true);
    const h = await pedir(server, { method: 'HEAD' });
    assert.equal(h.status, 200);
    assert.equal(h.corpo, '');
    assert.equal(h.headers['cache-control'], 'no-store');
    assert.equal(consulta.mock.callCount(), 1);
    assert.equal(consulta.mock.calls[0].arguments[0].text, 'SELECT 1');
    assert.ok(consulta.mock.calls[0].arguments[0].query_timeout > 0);
  });

  test('pedido condicional ou de outra origem não vira 304 nem erro', async () => {
    for (const headers of [{ 'If-None-Match': '*' }, { Origin: 'https://outra.exemplo.test' }]) {
      const r = await pedir(server, { headers });
      conferirMinimo(r, true);
      assert.equal(r.headers.etag, undefined);
    }
  });

  test('a raiz continua igual e não consulta o banco; POST /health não existe', async () => {
    const antes = consulta.mock.callCount();
    const r = await pedir(server, { path: '/' });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.corpo), { message: 'Nexus API está online 🔥', version: '1.0.0' });
    assert.equal((await pedir(server, { method: 'POST' })).status, 404);
    assert.equal(consulta.mock.callCount(), antes);
  });
});

describe('/health: banco fora, lento e muitos pedidos', () => {
  test('negado: banco fora = 503 por GET e HEAD, sem texto do erro nem log', async (t) => {
    const logs = [];
    for (const m of ['log', 'warn', 'error']) t.mock.method(console, m, (...a) => { logs.push(a); });
    const { server } = await montar(t, async () => { throw erroComSegredo(); });
    conferirMinimo(await pedir(server), false);
    const h = await pedir(server, { method: 'HEAD' });
    assert.equal(h.status, 503);
    assert.equal(h.corpo, '');
    assert.deepEqual(logs, []);
  });

  test('negado: erro lançado na hora também é 503', async (t) => {
    const { server } = await montar(t, () => { throw erroComSegredo(); });
    conferirMinimo(await pedir(server), false);
  });

  test('negado: banco lento = 503 no tempo limite; travado, não empilha consultas; volta quando ele volta', async (t) => {
    let soltar;
    let travado = true;
    const { server, relogio, consulta } = await montar(t, () => (travado ? new Promise((r) => { soltar = r; }) : Promise.resolve()));
    const inicio = performance.now();
    conferirMinimo(await pedir(server), false);
    assert.ok(performance.now() - inicio < 1500);
    for (let i = 1; i <= 3; i += 1) {
      relogio.agora += 6000;
      conferirMinimo(await pedir(server), false);
    }
    assert.equal(consulta.mock.callCount(), 1);
    // A resposta atrasada não conta como «banco bem»: só a próxima consulta.
    soltar();
    await esperar(5);
    conferirMinimo(await pedir(server), false);
    travado = false;
    relogio.agora += 6000;
    conferirMinimo(await pedir(server), true);
    assert.equal(consulta.mock.callCount(), 2);
  });

  test('muitos pedidos ao mesmo tempo: uma consulta; o resultado vale só alguns segundos', async (t) => {
    let bem = true;
    const { server, relogio, consulta } = await montar(t, async () => {
      await esperar(10);
      if (!bem) throw erroComSegredo();
    }, { timeoutMs: 1000 });
    const muitos = await Promise.all(Array.from({ length: 200 }, () => pedir(server)));
    for (const r of muitos) conferirMinimo(r, true);
    assert.equal(consulta.mock.callCount(), 1);
    bem = false;
    relogio.agora = 4999;
    conferirMinimo(await pedir(server), true);
    relogio.agora = 5001;
    for (const r of await Promise.all(Array.from({ length: 200 }, () => pedir(server)))) conferirMinimo(r, false);
    assert.equal(consulta.mock.callCount(), 2);
  });
});
