// O contador de tentativas não pode liberar um bloqueio ativo ao encher.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_WRONG,
  MAX_TRACKED,
  lockedForSeconds,
  recordWrong,
  clearAttempts,
  resetAllAttempts
} = require('../lib/password-attempts');

describe('contador de tentativas', () => {
  test('inundar com e-mails diferentes não solta uma conta travada', () => {
    resetAllAttempts();
    for (let i = 0; i < MAX_WRONG; i += 1) recordWrong('login:alvo@exemplo.test');
    assert.ok(lockedForSeconds('login:alvo@exemplo.test') > 0);
    for (let i = 0; i < MAX_TRACKED + 500; i += 1) recordWrong(`login:chave-${i}@exemplo.test`);
    assert.ok(lockedForSeconds('login:alvo@exemplo.test') > 0);
    clearAttempts('login:alvo@exemplo.test');
    resetAllAttempts();
  });

  test('a senha certa limpa só a chave dela', () => {
    resetAllAttempts();
    for (let i = 0; i < MAX_WRONG; i += 1) recordWrong('login:um@exemplo.test');
    for (let i = 0; i < MAX_WRONG; i += 1) recordWrong('login:dois@exemplo.test');
    assert.ok(lockedForSeconds('login:um@exemplo.test') > 0);
    assert.ok(lockedForSeconds('login:dois@exemplo.test') > 0);
    clearAttempts('login:um@exemplo.test');
    assert.equal(lockedForSeconds('login:um@exemplo.test'), 0);
    assert.ok(lockedForSeconds('login:dois@exemplo.test') > 0);
    resetAllAttempts();
  });
});
