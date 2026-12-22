// Pausa dos avisos por 24 h (N1 PR 2, 21/12). Banco simulado.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const { pausaAtiva, lerPausa, pausarAvisos, retomarAvisos, pausarAvisosPorCrise, PAUSA_HORAS } = require('../lib/reminder-pause');

function bancoFalso({ falhar = false, pausadoAte = null, registro } = {}) {
  return {
    query: async (sql, params) => {
      if (registro) registro.push({ sql: String(sql), params });
      if (falhar) throw Object.assign(new Error('sem coluna'), { code: '42703' });
      if (/SELECT to_jsonb\(users\)->>'reminders_paused_until'/i.test(String(sql))) return { rows: [{ pausado_ate: pausadoAte }] };
      if (/^UPDATE users SET reminders_paused_until/i.test(String(sql).trim())) return { rows: [{}] };
      return { rows: [] };
    }
  };
}

describe('pausa dos avisos', () => {
  test('pausaAtiva: só com data no futuro', () => {
    const agora = new Date('2026-12-21T12:00:00Z');
    assert.equal(pausaAtiva(null, agora), false);
    assert.equal(pausaAtiva('', agora), false);
    assert.equal(pausaAtiva('2026-12-21T11:00:00Z', agora), false);
    assert.equal(pausaAtiva('2026-12-21T13:00:00Z', agora), true);
    assert.equal(pausaAtiva(new Date('2026-12-22T00:00:00Z'), agora), true);
    assert.equal(pausaAtiva('lixo', agora), false);
  });

  test('pausar e retomar usam o id que recebem (do token)', async () => {
    const registro = [];
    await pausarAvisos(bancoFalso({ registro }), 5);
    await retomarAvisos(bancoFalso({ registro }), 5);
    assert.equal(registro[0].params[0], 5);
    assert.equal(registro[0].params[1], PAUSA_HORAS);
    assert.equal(registro[1].params[0], 5);
    assert.match(registro[1].sql, /SET reminders_paused_until = NULL/);
  });

  test('caso negado: falha ao gravar a pausa não quebra nada', async () => {
    const b = bancoFalso({ falhar: true });
    assert.equal(await pausarAvisos(b, 5), false);
    assert.equal(await retomarAvisos(b, 5), false);
    assert.equal(await pausarAvisosPorCrise(b, 5), false);
    assert.equal(await lerPausa(b, 5), null);
  });

  test('sem login (id vazio) nada é pedido', async () => {
    const registro = [];
    assert.equal(await pausarAvisos(bancoFalso({ registro }), null), false);
    assert.equal(registro.length, 0);
  });

  test('a crise pausa 24 h sem guardar o motivo', async () => {
    const registro = [];
    await pausarAvisosPorCrise(bancoFalso({ registro }), 5);
    assert.match(registro[0].sql, /make_interval\(hours => \$2\)/);
    assert.doesNotMatch(registro[0].sql, /motivo|reason|crisis/i);
    assert.deepEqual(registro[0].params, [5, 24]);
  });
});
