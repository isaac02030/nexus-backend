// Privacidade da IA com o Claude (decisão de 01/12, «Sim nas três»):
// 1) o pedido à Anthropic leva inference_geo "us" no corpo;
// 2) o contexto da missão sai quando a missão termina (e a limpeza
//    periódica pega o que sobrar), sem tocar em missão ativa.
// Banco simulado e IA interceptada: nada sai desta máquina.
const { describe, test, mock, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const express = require('express');
const { Pool } = require('pg');
const AnthropicSDK = require('@anthropic-ai/sdk');
const { withAuthDb } = require('./helpers/auth-db');

process.env.JWT_SECRET = 'teste-apenas-local';
process.env.DATABASE_URL = 'postgres://127.0.0.1:5432/nexus_teste';

const Anthropic = AnthropicSDK.default || AnthropicSDK.Anthropic || AnthropicSDK;
const assistantRouter = require('../routes/assistant');
const missionsRouter = require('../routes/missions');
const {
  FINAL_MISSION_STATUSES,
  clearEndedMissionContext,
  sweepMissionContexts
} = require('../lib/mission-context-cleanup');
const { ACCOUNT_DELETION_STEPS } = require('../lib/account-deletion');
const { resetContextGate } = require('../lib/context-gate');

const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
const root = path.join(__dirname, '..');

// Banco falso só para a lib: guarda cada comando.
function fakeDb(respond = () => ({ rows: [], rowCount: 0 })) {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push({ text: norm(sql), params });
      return respond(norm(sql), params);
    }
  };
}

describe('inference_geo "us" no pedido à Anthropic', { concurrency: 1 }, () => {
  const originalKey = process.env.ANTHROPIC_API_KEY;
  after(() => {
    assistantRouter.setAiClientForTests(null);
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
  });

  test('o SDK de verdade (1.15.0) põe inference_geo: "us" no corpo de POST /v1/messages', async () => {
    const pedidos = [];
    // fetch falso: o SDK monta o pedido HTTP inteiro, mas nada sai daqui.
    const fakeFetch = async (url, init) => {
      pedidos.push({ url: String(url), method: init.method, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({
        id: 'msg_teste', type: 'message', role: 'assistant', model: 'claude-haiku-5-5',
        content: [{ type: 'text', text: 'Hoje: 10 minutos.' }],
        stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1, inference_geo: 'us' }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    process.env.ANTHROPIC_API_KEY = 'chave-falsa-de-teste';
    assistantRouter.setAiClientForTests(new Anthropic({ apiKey: 'chave-falsa-de-teste', fetch: fakeFetch, maxRetries: 0 }));

    const pool = mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => {
      const text = norm(sql);
      if (/FROM missions/.test(text) && Number(params[0]) === 501 && Number(params[1]) === 51) {
        return { rows: [{
          id: 501, user_id: 51, partner_id: null, status: 'active', mode: 'solo', category: 'habito',
          title: 'Caminhar todo dia de manhã', daily_minimum: '10 minutos', context: 'Caminho perto de casa.',
          started_at: new Date(), duration_days: 30, mission_weekdays: null
        }] };
      }
      return { rows: [] };
    }));
    const app = express();
    app.use(express.json());
    app.use('/api/assistant', assistantRouter);
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    try {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/api/assistant/mission`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt.sign({ userId: 51 }, process.env.JWT_SECRET)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mission_id: 501, question: 'que tênis uso?' })
      });
      const body = await r.json();
      assert.equal(body.source, 'ai');
      assert.equal(pedidos.length, 1);
      assert.equal(pedidos[0].method, 'POST');
      assert.equal(new URL(pedidos[0].url).pathname, '/v1/messages');
      assert.equal(pedidos[0].body.inference_geo, 'us');
      assert.equal(pedidos[0].body.model, 'claude-haiku-5-5');
    } finally {
      pool.mock.restore();
      await new Promise((r) => server.close(r));
    }
  });

  test('o valor é fixo no código (sem variável de ambiente que troque para "global")', () => {
    const src = fs.readFileSync(path.join(root, 'routes', 'assistant.js'), 'utf8');
    assert.match(src, /const ASSISTANT_INFERENCE_GEO = 'us';/);
    assert.match(src, /inference_geo: ASSISTANT_INFERENCE_GEO,/);
    assert.doesNotMatch(src, /process\.env\.[A-Z_]*GEO/);
    assert.equal((src.match(/messages\.create\(/g) || []).length, 1, 'uma chamada só ao modelo');
  });
});

describe('lib/mission-context-cleanup', () => {
  test('estados finais = os que o código grava (completed, abandoned)', () => {
    assert.deepEqual([...FINAL_MISSION_STATUSES], ['completed', 'abandoned']);
    const fontes = ['checkins.js', 'missions.js'].map((f) => fs.readFileSync(path.join(root, 'routes', f), 'utf8')).join('\n');
    // Só os UPDATE da tabela missions (mission_matches tem o seu 'ended').
    const blocos = [...fontes.matchAll(/UPDATE missions\b[^`]*/g)].map((m) => m[0]);
    const gravados = new Set(blocos.flatMap((b) => [...b.matchAll(/(?:status = (?:CASE [^']*THEN )?)'([a-z]+)'/g)].map((m) => m[1])));
    assert.ok(gravados.has('completed') && gravados.has('abandoned'));
    for (const s of gravados) {
      assert.ok(['active', 'waiting', 'completed', 'abandoned'].includes(s), `estado novo no código: ${s}`);
    }
  });

  test('na transição: zera o contexto e apaga o resumo, só de missão em estado final', async () => {
    const d = fakeDb();
    await clearEndedMissionContext(d, { missionId: '7', userId: 3 });
    // As notas da dupla (023) vêm depois, com o mesmo filtro do estado.
    const duo = d.calls.filter((c) => /duo_assistant/.test(c.text));
    assert.equal(duo.length, 2);
    for (const c of duo) assert.deepEqual(c.params, [7, 3]);
    d.calls.splice(0, d.calls.length, ...d.calls.filter((c) => !/duo_assistant/.test(c.text)));
    assert.equal(d.calls.length, 2);
    const [upd, del] = d.calls;
    assert.match(upd.text, /^UPDATE missions SET context = NULL WHERE context IS NOT NULL AND status IN \('completed', 'abandoned'\) AND \(id = \$1 OR user_id = \$2\)$/);
    assert.deepEqual(upd.params, [7, 3]);
    assert.match(del.text, /^DELETE FROM assistant_contexts ac USING missions m WHERE ac\.mission_id = m\.id AND m\.status IN \('completed', 'abandoned'\) AND \(m\.id = \$1 OR m\.user_id = \$2\)$/);
    assert.deepEqual(del.params, [7, 3]);
    // Negado: nenhum comando sem o filtro do estado (missão ativa fica).
    for (const c of d.calls) assert.match(c.text, /status IN \('completed', 'abandoned'\)/);
    assert.doesNotMatch(upd.text, /'active'/);
  });

  test('limpeza periódica: estado final ou ativa vencida há mais de 30 dias; resumo vencido sai', async () => {
    const d = fakeDb(() => ({ rows: [], rowCount: 2 }));
    const r = await sweepMissionContexts(d);
    assert.equal(d.calls.filter((c) => /duo_assistant/.test(c.text)).length, 2, 'notas da dupla (023)');
    d.calls.splice(0, d.calls.length, ...d.calls.filter((c) => !/duo_assistant/.test(c.text)));
    assert.equal(d.calls.length, 3);
    assert.match(d.calls[0].text, /^UPDATE missions SET context = NULL WHERE context IS NOT NULL AND \(status IN \('completed', 'abandoned'\) OR \(status = 'active' AND ends_at IS NOT NULL AND ends_at <= NOW\(\) - INTERVAL '30 days'\)\)$/);
    assert.match(d.calls[1].text, /m\.status IN \('completed', 'abandoned'\) OR \(m\.status = 'active' AND m\.ends_at IS NOT NULL AND m\.ends_at <= NOW\(\) - INTERVAL '30 days'\)/);
    assert.equal(d.calls[2].text, 'DELETE FROM assistant_contexts WHERE expires_at <= NOW()');
    assert.deepEqual(r, { missions: 2, summaries: 4 });
  });

  test('antes das migrações 019/021: no-op calmo, sem log; outro erro: só o código no log, nunca lança', async () => {
    const logged = [];
    const spy = mock.method(console, 'error', (...a) => { logged.push(a.map(String).join(' ')); });
    try {
      const ausente = fakeDb((text) => {
        throw Object.assign(new Error('texto da pessoa: SEGREDO'), { code: /assistant_contexts/.test(text) ? '42P01' : '42703' });
      });
      assert.deepEqual(await clearEndedMissionContext(ausente, { missionId: 1, userId: 1 }), { missions: 0, summaries: 0 });
      await sweepMissionContexts(ausente);
      assert.equal(logged.length, 0);

      const quebrado = fakeDb(() => { throw Object.assign(new Error('falhou com SEGREDO'), { code: '57014' }); });
      await clearEndedMissionContext(quebrado, { missionId: 1, userId: 1 });
      assert.equal(logged.length, 4, 'contexto, resumo e as duas tabelas da dupla (023)');
      for (const l of logged) {
        assert.match(l, /57014/);
        assert.doesNotMatch(l, /SEGREDO/);
      }
    } finally {
      spy.mock.restore();
    }
  });

  test('apagar a conta apaga: resumo por comando explícito e missões da pessoa; contexto passado ao parceiro vira NULL', () => {
    const byName = Object.fromEntries(ACCOUNT_DELETION_STEPS.map((s) => [s.name, norm(s.sql)]));
    assert.match(byName.contexto_das_missoes_passadas, /^UPDATE missions SET context = NULL WHERE user_id = \$1/);
    assert.match(byName.memoria_do_assistente, /^DELETE FROM assistant_contexts WHERE user_id = \$1/);
    assert.ok(Object.values(byName).some((s) => s === 'DELETE FROM missions WHERE user_id = $1'));
    // Segunda trava: as chaves da 019 com ON DELETE CASCADE.
    const m019 = fs.readFileSync(path.join(root, 'migrations', '019_assistant_context.sql'), 'utf8');
    assert.match(m019, /user_id INTEGER NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
    assert.match(m019, /mission_id INTEGER NOT NULL REFERENCES missions\(id\) ON DELETE CASCADE/);
  });

  test('apagar a conta da parceira do Duo antigo: a descrição e o resumo da missão do outro saem, antes de soltar o partner_id', () => {
    const names = ACCOUNT_DELETION_STEPS.map((s) => s.name);
    const i = names.indexOf('contexto_da_missao_do_outro');
    const j = names.indexOf('resumo_da_missao_do_outro');
    const k = names.indexOf('missoes_do_outro_sem_parceiro');
    assert.ok(i >= 0 && j > i && k > j, names.join(','));
    const ctx = norm(ACCOUNT_DELETION_STEPS[i].sql);
    assert.match(ctx, /^UPDATE missions SET context = NULL WHERE partner_id = \$1 AND \(user_id IS NULL OR user_id <> \$1\) AND COALESCE\(mode, ''\) <> 'rival' AND NOT EXISTS/);
    assert.match(norm(ACCOUNT_DELETION_STEPS[j].sql), /^DELETE FROM assistant_contexts WHERE mission_id IN \( ?SELECT m\.id FROM missions m WHERE m\.partner_id = \$1/);
    assert.equal(ACCOUNT_DELETION_STEPS[i].optional, true);
    assert.deepEqual(ACCOUNT_DELETION_STEPS[i].missingCodes, ['42703']);
    assert.equal(ACCOUNT_DELETION_STEPS[j].optional, true);
  });

  test('a rotina dos lembretes também roda a limpeza (e o desligamento a para)', () => {
    const src = fs.readFileSync(path.join(root, 'routes', 'notifications.js'), 'utf8');
    const start = src.slice(src.indexOf('function startReminderScheduler'), src.indexOf('let contextSweepRunning'));
    assert.match(start, /reminderTimers\.push\(setInterval\(runMissionContextSweep, 60 \* 60 \* 1000\)\)/);
    assert.match(src, /await sweepMissionContexts\(db\)/);
  });
});

describe('rotas: fim da missão e o PATCH do contexto', { concurrency: 1 }, () => {
  const st = {};
  function reset() {
    st.queries = [];
    st.mission = { id: 7, user_id: 1, partner_id: null, status: 'active', mode: 'solo', context: 'Faço um app.' };
  }
  function handle(sql, params = []) {
    const text = norm(sql);
    st.queries.push({ text, params });
    const own = Number(params[0]) === st.mission.id
      && (Number(params[1]) === st.mission.user_id || Number(params[1]) === st.mission.partner_id);
    if (/^SELECT \* FROM missions WHERE id = \$1 AND status = 'active'/.test(text)) {
      return { rows: own && st.mission.status === 'active' ? [st.mission] : [] };
    }
    if (/^UPDATE missions m SET context = \$3/.test(text)) {
      const allowed = params[3] === true || !FINAL_MISSION_STATUSES.includes(st.mission.status);
      if (!own || !allowed) return { rows: [] };
      st.mission.context = params[2];
      return { rows: [{ id: 7, context: params[2] }] };
    }
    if (/^SELECT 1 FROM missions m WHERE m\.id = \$1/.test(text)) {
      return { rows: own && FINAL_MISSION_STATUSES.includes(st.mission.status) ? [{ '?column?': 1 }] : [] };
    }
    if (/^UPDATE missions SET user_id = partner_id, partner_id = NULL, mode = 'solo', commitment_window = NULL, description = NULL, user_contact = CASE WHEN mode = 'rival' THEN NULL ELSE partner_contact END, partner_contact = NULL WHERE id = \$1$/.test(text)
      || /^UPDATE missions SET partner_id = NULL, mode = 'solo', user_contact = CASE WHEN mode = 'rival' THEN NULL ELSE user_contact END, partner_contact = NULL WHERE id = \$1$/.test(text)) {
      if (/user_id = partner_id/.test(text)) st.mission.user_id = st.mission.partner_id;
      st.mission.partner_id = null;
      st.mission.mode = 'solo';
      return { rows: [], rowCount: 1 };
    }
    if (text === 'UPDATE missions SET context = NULL WHERE id = $1 AND context IS NOT NULL') {
      if (Number(params[0]) === st.mission.id) st.mission.context = null;
      return { rows: [], rowCount: 1 };
    }
    if (/^UPDATE missions SET status = 'abandoned'/.test(text)) {
      st.mission.status = 'abandoned';
      return { rows: [], rowCount: 1 };
    }
    if (/^UPDATE missions SET context = NULL/.test(text)) {
      if (FINAL_MISSION_STATUSES.includes(st.mission.status)) st.mission.context = null;
      return { rows: [], rowCount: 1 };
    }
    return { rows: [] };
  }

  const app = express();
  app.use(express.json());
  app.use('/api/missions', missionsRouter);
  let server;
  let baseUrl;
  async function call(method, p, body, user = 1) {
    const r = await fetch(`${baseUrl}${p}`, {
      method,
      headers: { Authorization: `Bearer ${jwt.sign({ userId: user }, process.env.JWT_SECRET)}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: r.status, body: await r.json() };
  }
  const cleanups = () => st.queries.filter((q) => /^UPDATE missions SET context = NULL|^DELETE FROM assistant_contexts/.test(q.text));

  before(async () => {
    mock.method(Pool.prototype, 'query', withAuthDb(async (sql, params) => handle(sql, params)));
    // Sem par (mission_matches): a transação do fim do par não acha nada.
    mock.method(Pool.prototype, 'connect', async () => ({ query: async (sql, params) => handle(sql, params), release() {} }));
    await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    mock.restoreAll();
    if (server) await new Promise((r) => server.close(r));
  });
  beforeEach(() => { reset(); resetContextGate(); });

  test('sair da missão solo: vira abandoned e o contexto sai na hora (depois do UPDATE do estado)', async () => {
    const res = await call('POST', '/api/missions/7/abandon', {});
    assert.equal(res.status, 200);
    assert.equal(st.mission.status, 'abandoned');
    assert.equal(st.mission.context, null);
    const iStatus = st.queries.findIndex((q) => /^UPDATE missions SET status = 'abandoned'/.test(q.text));
    const iClear = st.queries.findIndex((q) => /^UPDATE missions SET context = NULL/.test(q.text));
    assert.ok(iStatus >= 0 && iClear > iStatus);
    assert.equal(cleanups().length, 2);
  });

  test('negado: outra pessoa não encerra nem apaga o contexto de quem não é dela', async () => {
    const res = await call('POST', '/api/missions/7/abandon', {}, 2);
    assert.equal(res.status, 404);
    assert.equal(st.mission.status, 'active');
    assert.equal(st.mission.context, 'Faço um app.');
    assert.equal(cleanups().length, 0);
  });

  test('negado: missão ativa continua com o contexto (PATCH grava; nada de limpeza)', async () => {
    const res = await call('PATCH', '/api/missions/7/context', { context: 'Novo contexto.' });
    assert.equal(res.status, 200);
    assert.equal(st.mission.context, 'Novo contexto.');
    const q = st.queries.find((item) => /^UPDATE missions m SET context/.test(item.text));
    assert.match(q.text, /AND \(\$4::boolean OR m\.status NOT IN \('completed', 'abandoned'\)\)/);
    assert.deepEqual(q.params, [7, 1, 'Novo contexto.', false]);
    assert.equal(cleanups().length, 0);
  });

  test('missão terminada: contexto novo é recusado (409 calmo); nada gravado', async () => {
    st.mission.status = 'completed';
    st.mission.context = null;
    const res = await call('PATCH', '/api/missions/7/context', { context: 'Mais um.' });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'mission_ended');
    assert.equal(res.body.error, 'Esta missão já terminou, então a descrição não é guardada. Para o Grande Irmão te acompanhar, comece uma missão nova.');
    assert.equal(st.mission.context, null);
  });

  test('esvaziar o campo pelo PATCH apaga (NULL), até numa missão terminada', async () => {
    const ativa = await call('PATCH', '/api/missions/7/context', { context: '   ' });
    assert.equal(ativa.status, 200);
    assert.equal(ativa.body.context, null);
    assert.equal(st.mission.context, null);
    st.mission.status = 'abandoned';
    st.mission.context = 'sobrou';
    const fim = await call('PATCH', '/api/missions/7/context', { context: '' });
    assert.equal(fim.status, 200);
    assert.equal(st.mission.context, null);
  });

  // Duo antigo (partner_id na mesma missão), decisão de 01/12, item 2.
  for (const [quem, user, rota] of [
    ['a parceira sai', 2, 'abandon'],
    ['o dono sai (a missão passa à parceira)', 1, 'abandon'],
    ['a dona continua sozinha (a parceira sai)', 1, 'continue-solo'],
    ['a parceira continua sozinha (o dono sai)', 2, 'continue-solo']
  ]) {
    test(`Duo antigo: ${quem}: a missão segue ativa, sem a descrição e sem o resumo`, async () => {
      Object.assign(st.mission, { partner_id: 2, mode: 'parceiro' });
      const res = await call('POST', `/api/missions/7/${rota}`, {}, user);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(st.mission.status, 'active');
      assert.equal(st.mission.partner_id, null);
      assert.equal(st.mission.context, null);
      assert.ok(st.queries.some((q) => q.text === 'DELETE FROM assistant_contexts WHERE mission_id = $1' && Number(q.params[0]) === 7));
    });
  }

  test('negado: no Duo antigo, quem não participa não tira ninguém nem apaga a descrição', async () => {
    Object.assign(st.mission, { partner_id: 2, mode: 'parceiro' });
    for (const rota of ['abandon', 'continue-solo']) {
      const res = await call('POST', `/api/missions/7/${rota}`, {}, 3);
      assert.equal(res.status, 404);
    }
    assert.equal(st.mission.context, 'Faço um app.');
    assert.equal(cleanups().length, 0);
  });

  test('o que a pessoa lê diz «descrição», sem «contexto» nem «caracteres» (decisão de 01/12); códigos iguais', async () => {
    const longo = await call('PATCH', '/api/missions/7/context', { context: 'a'.repeat(281) });
    assert.equal(longo.status, 400);
    assert.equal(longo.body.code, 'context_too_long');
    assert.equal(longo.body.error, 'A descrição passou do limite de 280 letras. Encurte um pouco e guarde de novo.');
    const tipo = await call('PATCH', '/api/missions/7/context', { context: 42 });
    assert.equal(tipo.body.code, 'invalid_context');
    assert.equal(tipo.body.error, 'A descrição precisa ser um texto. Escreva de novo e guarde.');
    const crise = await call('PATCH', '/api/missions/7/context', { context: 'quero me matar' });
    assert.equal(crise.body.message, 'A descrição não foi guardada. Se você está passando por um momento difícil, veja os contatos de ajuda abaixo.');
    const ok = await call('PATCH', '/api/missions/7/context', { context: 'Faço um app.' });
    assert.deepEqual(ok.body, { saved: true, context: 'Faço um app.', message: 'Descrição guardada.' });
    const apagada = await call('PATCH', '/api/missions/7/context', { context: '' });
    assert.deepEqual(apagada.body, { saved: true, context: null, message: 'Descrição apagada.' });

    // Fonte: nenhuma frase entre aspas em routes/missions.js fala «contexto»
    // ou «caracteres» (comentários e nomes de código ficam de fora).
    const src = fs.readFileSync(path.join(root, 'routes', 'missions.js'), 'utf8')
      .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    const frases = [...src.matchAll(/(['`])((?:(?!\1).)*?)\1/g)].map((m) => m[2]).filter((t) => /\s/.test(t));
    for (const f of frases) {
      assert.doesNotMatch(f, /contexto|caracteres/i, f);
    }
    assert.match(src, /'Ainda não dá para guardar a descrição\. Tente de novo mais tarde\.'/);
    assert.match(src, /'Não deu para guardar a descrição agora\. Tente de novo daqui a pouco\.'/);
    assert.match(src, /'Você já mudou a descrição 5 vezes hoje\. Amanhã dá para mudar de novo\.'/);
  });

  test('negado: outra pessoa numa missão terminada recebe 404, não 409 (não revela que existe)', async () => {
    st.mission.status = 'completed';
    const res = await call('PATCH', '/api/missions/7/context', { context: 'x' }, 2);
    assert.equal(res.status, 404);
  });
});
