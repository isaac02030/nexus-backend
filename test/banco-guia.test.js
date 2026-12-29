// O guia e o bootstrap do banco têm de descrever as migrações que existem.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const guia = fs.readFileSync(path.join(ROOT, 'docs', 'banco-seguranca.md'), 'utf8');
const bootstrap = fs.readFileSync(path.join(ROOT, 'database.sql'), 'utf8');
const existentes = fs.readdirSync(path.join(ROOT, 'migrations'))
  .filter((nome) => nome.endsWith('.sql'))
  .map((nome) => nome.match(/^(\d{3})_/)[1])
  .sort();

describe('guia do banco', () => {
  test('as migrações listadas no guia são as que existem', () => {
    const esperados = Array.from({ length: 15 }, (_, i) => String(i + 1).padStart(3, '0'))
      .concat(['017', '018', '019', '020', '021', '022', '023', '024', '025', '026', '027', '028', '029', '030', '031', '032', '034', '035', '036', '037', '038']);
    assert.deepEqual(existentes, esperados);
    assert.doesNotMatch(guia, /001` a `009/);
    assert.match(guia, /001` a `015`, depois `017`, `018`, `019`, `020`, `021`, `022`, `023`, `024`, `025`, `026`, `027`, `028`, `029`, `030`, `031`, `032`, `034`, `035`, `036`, `037` e `038`/);
    assert.equal(existentes.includes('016'), false);
  });

  test('o bootstrap avisa que cobre só as primeiras', () => {
    assert.match(bootstrap, /bootstrap aplica só 001-006/);
    assert.match(bootstrap, /007-015, 017, 018, 019, 020, 021, 022 e 023 em ordem/);
    assert.match(guia, /não foi aplicada/);
  });

  test('o TLS do Railway ficou registrado no guia', () => {
    assert.match(guia, /postgres\.railway\.internal/);
    assert.match(guia, /verify-ca/);
  });
});
