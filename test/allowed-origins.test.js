const test = require('node:test');
const assert = require('node:assert/strict');
const { buildAllowedOrigins } = require('../lib/allowed-origins');

test('produção: só o site publicado entra no CORS', () => {
  const production = buildAllowedOrigins('production');
  assert.equal(production.has('https://isaac02030.github.io'), true);
  for (const origem of [
    'http://localhost:3000', 'http://localhost:4173', 'http://localhost:5173',
    'http://127.0.0.1:3000', 'http://127.0.0.1:4173', 'http://127.0.0.1:5173',
    'http://localhost:5500', 'http://127.0.0.1:5500', 'http://localhost:8080'
  ]) {
    assert.equal(production.has(origem), false, `${origem} não deve entrar em produção`);
  }
});

test('fora de produção: o site e as origens locais continuam iguais', () => {
  for (const ambiente of ['development', 'test', '']) {
    const origens = buildAllowedOrigins(ambiente);
    assert.equal(origens.has('https://isaac02030.github.io'), true);
    assert.equal(origens.has('http://localhost:5173'), true);
    assert.equal(origens.has('http://127.0.0.1:5173'), true);
    assert.equal(origens.has('http://localhost:8080'), true);
  }
});
