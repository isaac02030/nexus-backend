// O navegador só manda X-Timezone se o preflight autorizar o cabeçalho.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const app = require('../server');

function preflight(headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      method: 'OPTIONS',
      path: '/api/checkins',
      headers: {
        Origin: 'http://localhost:8080',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': headers
      }
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

let server;

test('CORS permite X-Timezone e mantém Authorization e Content-Type', async (t) => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const pedido = await preflight('authorization,content-type,x-timezone');
  assert.ok(pedido.status < 400);
  assert.equal(pedido.headers['access-control-allow-origin'], 'http://localhost:8080');
  const lista = String(pedido.headers['access-control-allow-headers'] || '').toLowerCase();
  assert.match(lista, /authorization/);
  assert.match(lista, /content-type/);
  assert.match(lista, /x-timezone/);

  const siteAtual = await preflight('authorization,content-type');
  assert.ok(siteAtual.status < 400);
  assert.match(String(siteAtual.headers['access-control-allow-headers'] || '').toLowerCase(), /x-timezone/);
});
