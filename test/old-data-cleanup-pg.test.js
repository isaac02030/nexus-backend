// Limpeza dos dados antigos (lib/old-data-cleanup.js) no Postgres real, com o
// papel do app (nexus_app). ⚠️ Prova sobretudo o que NÃO sai.
// Pulado sem OLD_DATA_TEST_DATABASE_URL apontando para um banco LOCAL e
// descartável (nexus_old_data_test; o esquema é recriado).
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.OLD_DATA_TEST_DATABASE_URL || '';
const localTestDb = /\/nexus_old_data_test$/.test(dbUrl) && /@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const psqlFile = (file) => execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q',
  '-c', 'SET client_min_messages TO warning', '-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });

test('Postgres: limpeza dos dados antigos', {
  skip: localTestDb ? false : 'Defina OLD_DATA_TEST_DATABASE_URL para um Postgres local descartável (nexus_old_data_test).',
  timeout: 120000
}, async (t) => {
  const { Client } = require('pg');
  const admin = new Client({ connectionString: dbUrl });
  await admin.connect();
  t.after(async () => { try { await admin.end(); } catch (_) { /* nada */ } });
  const q = async (sql, p) => (await admin.query(sql, p)).rows;
  await q('DROP SCHEMA IF EXISTS public CASCADE');
  await q('CREATE SCHEMA public');
  const files = fs.readdirSync(path.join(repoRoot, 'migrations')).filter((n) => /^\d{3}_.*\.sql$/.test(n)).sort();
  for (const f of files) psqlFile(path.join(repoRoot, 'migrations', f));
  psqlFile(path.join(repoRoot, 'scripts', 'sql', 'papel-do-app.sql'));

  const appUrl = new URL(dbUrl);
  appUrl.username = 'nexus_app';
  appUrl.password = '';
  Object.assign(process.env, { DATABASE_URL: appUrl.toString(), DATABASE_SSL: 'disable', JWT_SECRET: 'teste-apenas-local', NODE_ENV: 'test', OLD_DATA_CLEANUP: 'on' });
  const jwt = require('jsonwebtoken');
  const webpush = require('web-push');
  const app = require('../server');
  const { db } = require('../lib/db');
  const { sweepOldData } = require('../lib/old-data-cleanup');
  const { runMissionContextSweep, deliverRuleReminders } = require('../routes/notifications');
  const { endLinkedMissionMatch } = require('../routes/missions');
  t.after(async () => { try { await db.end(); } catch (_) { /* nada */ } });
  assert.equal((await db.query('SELECT current_user AS u')).rows[0].u, 'nexus_app');
  const logs = [];
  mock.method(console, 'log', (...a) => logs.push(a.join(' ')));
  mock.method(console, 'error', (...a) => logs.push(a.join(' ')));
  t.after(() => mock.restoreAll());

  let nextUser = 100;
  const person = async () => {
    nextUser += 1;
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES ($1, $2, $3, 'x', NOW())`,
      [nextUser, `p${nextUser}`, `p${nextUser}@exemplo.test`]);
    return nextUser;
  };
  // ago: há quanto tempo é a data final (null = sem data). Tudo preenchido.
  const mission = async (owner, { status = 'completed', ago = '12 months 1 day', partner = null, mode = 'solo', last = null } = {}) => {
    const id = (await q(`INSERT INTO missions (user_id, partner_id, title, category, level, status, mode, duration_days, proof_mode,
        daily_minimum, why_it_matters, fallback_plan, direction, urge_plan, commitment_window, user_contact, partner_contact, started_at, ends_at)
      VALUES ($1, $2, 'Titulo', 'habito', 'iniciante', $3, $4, 30, 'self_report', 'minimo', 'porque', 'plano b', 'menos',
        'plano-vontade', 'quando-onde', 'contato-dono', $5, NOW() - COALESCE($6, '13 months')::interval - INTERVAL '30 days', NOW() - $6::interval)
      RETURNING id`, [owner, partner, status, mode, partner ? 'contato-par' : null, ago]))[0].id;
    for (const u of [owner, partner].filter(Boolean)) {
      for (const day of [1, 2]) {
        await q(`INSERT INTO checkins (mission_id, user_id, day_number, completed, note, relapse, created_at)
                 VALUES ($1, $2, $3, true, 'nota-privada', $4, NOW() - $5::interval)`, [id, u, day, day === 2, last || ago || '13 months']);
      }
    }
    return id;
  };
  const pairUp = (a, b, status = 'active') => q(
    `INSERT INTO mission_matches (mission_a_id, mission_b_id, mode, status, ended_at) VALUES ($1, $2, 'rival', $3::text, CASE WHEN $3::text = 'ended' THEN NOW() END)`, [a, b, status]);
  const marks = (id, owner) => q(`SELECT urge_plan IS NOT NULL AS plano, commitment_window IS NOT NULL AS quando, user_contact IS NOT NULL AS dono,
      partner_contact IS NOT NULL AS par, (SELECT COUNT(*)::int FROM checkins WHERE mission_id = m.id AND note IS NOT NULL) AS notas,
      (SELECT COUNT(*)::int FROM checkins WHERE mission_id = m.id AND relapse) AS limites FROM missions m WHERE id = $1`, [id]).then((r) => r[0]);
  const FULL = { plano: true, quando: true, dono: true, par: false, notas: 2, limites: 1 };
  const EMPTY = { plano: false, quando: false, dono: false, par: false, notas: 0, limites: 0 };
  const DUO_FULL = { ...FULL, par: true, notas: 4, limites: 2 };
  // Todas as linhas, sem os seis campos que a limpeza pode esvaziar.
  const skeleton = async () => ({
    missions: await q(`SELECT to_jsonb(m) - ARRAY['urge_plan', 'commitment_window', 'user_contact', 'partner_contact'] AS r FROM missions m ORDER BY id`),
    checkins: await q(`SELECT to_jsonb(c) - ARRAY['note', 'relapse'] AS r FROM checkins c ORDER BY id`),
    messages: await q('SELECT * FROM messages ORDER BY id'),
    coins: await q('SELECT * FROM coin_ledger ORDER BY id'),
    matches: await q('SELECT * FROM mission_matches ORDER BY id'),
    members: await q('SELECT * FROM community_members ORDER BY id'),
    users: await q('SELECT * FROM users ORDER BY id')
  });
  const everything = async () => ({
    missions: await q('SELECT * FROM missions ORDER BY id'), checkins: await q('SELECT * FROM checkins ORDER BY id'),
    notices: await q('SELECT * FROM notification_log ORDER BY id'), decisions: await q('SELECT * FROM moderation_decisions ORDER BY id'),
    outcomes: await q('SELECT * FROM report_outcomes ORDER BY id'), proofs: await q('SELECT * FROM acceptance_proofs ORDER BY terms_version')
  });

  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const get = async (p, user) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api${p}`, {
      headers: { Authorization: `Bearer ${jwt.sign({ userId: user, pv: 0 }, process.env.JWT_SECRET)}` }
    });
    assert.equal(r.status, 200, p);
    return r.json();
  };

  // ---------- Os casos ----------
  const [A, B, C, D, E] = [await person(), await person(), await person(), await person(), await person()];
  const cases = {
    'concluída há 12 meses e 1 dia': [await mission(A), EMPTY],
    'encerrada há 12 meses e 1 dia': [await mission(A, { status: 'abandoned' }), EMPTY],
    'há 11 meses': [await mission(A, { ago: '11 months' }), FULL],
    'encerrada há 11 meses': [await mission(A, { status: 'abandoned', ago: '11 months' }), FULL],
    'falta 1 hora para 12 meses': [await mission(A, { ago: '12 months -1 hours' }), FULL],
    'data final antiga, último registro há 11 meses': [await mission(A, { last: '11 months' }), FULL],
    'concluída sem data final': [await mission(A, { ago: null }), FULL],
    'encerrada sem data final': [await mission(A, { status: 'abandoned', ago: null }), FULL],
    'ativa, data final há 12 meses e 1 dia': [await mission(A, { status: 'active' }), EMPTY],
    'ativa, data final há 2 anos': [await mission(A, { status: 'active', ago: '2 years' }), EMPTY],
    'ativa, data final há 11 meses': [await mission(A, { status: 'active', ago: '11 months' }), FULL],
    'ativa, data final antiga, último registro há 11 meses': [await mission(A, { status: 'active', last: '11 months' }), FULL],
    'ativa, no prazo': [await mission(A, { status: 'active', ago: '-10 days' }), FULL],
    'ativa sem data': [await mission(A, { status: 'active', ago: null }), FULL],
    'esperando': [await mission(A, { status: 'waiting', ago: '2 years' }), FULL],
    'pausada (estado que não existe hoje)': [await mission(A, { status: 'paused', ago: '2 years' }), FULL],
    'Duo há 12 meses e 1 dia': [await mission(B, { partner: C, mode: 'parceiro' }), EMPTY],
    'Duo há 11 meses': [await mission(B, { partner: C, mode: 'parceiro', ago: '11 months' }), DUO_FULL],
    'Duo ativo, data final há 2 anos': [await mission(B, { partner: C, mode: 'parceiro', status: 'active', ago: '2 years' }), EMPTY],
    'Duo ativo, no prazo': [await mission(B, { partner: C, mode: 'parceiro', status: 'active', ago: '-10 days' }), DUO_FULL]
  };
  // Rival: a missão de D acabou há mais de 12 meses; a de E, não (ou acabou).
  // Os dois contatos esperam a última; o resto segue a missão de cada um.
  const rival = async (other, status = 'active') => {
    const mine = await mission(D, { partner: E, mode: 'rival' });
    const theirs = await mission(E, { partner: D, mode: 'rival', ...other });
    await q('DELETE FROM checkins WHERE (mission_id = $1 AND user_id = $3) OR (mission_id = $2 AND user_id = $4)', [mine, theirs, E, D]);
    await pairUp(mine, theirs, status);
    if (status === 'ended') await q(`UPDATE missions SET partner_id = NULL, mode = 'solo' WHERE id IN ($1, $2)`, [mine, theirs]);
    return [mine, theirs];
  };
  const R_FULL = { ...FULL, par: true };
  for (const [name, other, status] of [
    ['a do outro está ativa, no prazo', { status: 'active', ago: '-10 days' }],
    ['a do outro não tem data final', { status: 'active', ago: null }],
    ['a do outro acabou há 11 meses', { ago: '11 months' }],
    ['par desfeito, a do outro acabou há 11 meses', { ago: '11 months' }, 'ended']
  ]) {
    const [mine, theirs] = await rival(other, status);
    cases[`Rival, ${name}: a minha`] = [mine, { ...EMPTY, dono: true, par: true }];
    cases[`Rival, ${name}: a dele`] = [theirs, R_FULL];
  }
  const [bothA, bothB] = await rival({});
  cases['Rival, as duas acabaram: a minha'] = [bothA, EMPTY];
  cases['Rival, as duas acabaram: a dele'] = [bothB, EMPTY];
  const [nuncaA, nuncaB] = await rival({ status: 'active', ago: '2 years' });
  cases['Rival, o outro nunca encerrou e a data dele passou: a minha'] = [nuncaA, EMPTY];
  cases['Rival, o outro nunca encerrou e a data dele passou: a dele'] = [nuncaB, EMPTY];
  // Um par vencido, desfeito depois pela rota: «seguir solo» não muda as datas.
  const [soloA, soloB] = await rival({ status: 'active' });
  assert.equal(await endLinkedMissionMatch(soloB, E), true);
  cases['par vencido, desfeito pela rota: a minha'] = [soloA, EMPTY];
  cases['par vencido, desfeito pela rota: a dele'] = [soloB, EMPTY];
  // Par antigo com outra pessoa não segura o Duo que veio depois.
  const later = await mission(B, { partner: C, mode: 'parceiro' });
  await pairUp(later, await mission(E, { status: 'active', ago: null }), 'ended');
  cases['par antigo com outra pessoa, depois Duo'] = [later, EMPTY];

  // ---------- Avisos ----------
  const m0 = cases['ativa sem data'][0];
  const notice = (kind, days, u = A, m = m0) => q(
    'INSERT INTO notification_log (user_id, mission_id, kind, sent_on, created_at) VALUES ($1, $2, $3, CURRENT_DATE - $4::int, NOW() - $4::int * INTERVAL \'1 day\')', [u, m, kind, days]);
  const KINDS = ['chat', 'weekdays_change', 'main', 'extra_midday', 'volta', 'direction_switch'];
  for (const kind of KINDS) for (const days of [0, 89, 90, 91, 400]) await notice(kind, days);

  // ---------- Decisões, resultados e provas ----------
  // [medida, decidida há, desfeita há, sai?]
  const OLD = '12 months 1 day';
  const DECISIONS = [
    ['deleted', OLD, null, true], ['deleted', '11 months', null, false], ['deleted', '12 months -1 hours', null, false],
    ['hidden', OLD, null, true], ['hidden', OLD, '1 day', true], ['hidden', '11 months', '1 month', false],
    ['suspended', '3 years', null, false], ['suspended', '3 years', '11 months', false], ['suspended', '3 years', '12 months -1 hours', false],
    ['suspended', '3 years', OLD, true]
  ];
  const decision = async (item, [measure, ago, undone]) => (await q(
    `INSERT INTO moderation_decisions (user_id, measure, item_kind, item_id, rule, from_report, automatic, decided_at, reverted_at)
     VALUES ($1, $2, 'post', $3, 1, true, false, NOW() - $4::interval, NOW() - $5::interval) RETURNING id`, [A, measure, item, ago, undone]))[0].id;
  const outcome = async (item, ago) => (await q(
    `INSERT INTO report_outcomes (reporter_id, item_kind, report_id, outcome, reported_at, decided_at)
     VALUES ($1, 'post', $2, 'kept', NOW() - INTERVAL '3 years', NOW() - $3::interval) RETURNING id`, [A, item, ago]))[0].id;
  const proof = (version, left) => q(`INSERT INTO acceptance_proofs (email_code, key_fingerprint, terms_version, terms_accepted_at, apagar_em)
    VALUES (repeat('a', 64), repeat('a', 12), $1, NOW(), NOW() + $2::interval)`, [version, left]);
  const stays = { decisions: [], outcomes: [] };
  for (const [i, d] of DECISIONS.entries()) { const id = await decision(i + 1, d); if (!d[3]) stays.decisions.push(id); }
  for (const [i, [ago, out]] of [[OLD, true], ['12 months -1 hours', false], ['1 day', false]].entries()) { const id = await outcome(i + 1, ago); if (!out) stays.outcomes.push(id); }
  await proof('vencida', '-1 minutes');
  await proof('falta 1 hora', '1 hours');
  await proof('nova', '5 years');

  // Título, ranking e moedas: 3 missões antigas concluídas de 30 dias.
  await q(`INSERT INTO community_members (community_id, user_id) SELECT (SELECT MIN(id) FROM communities), u FROM unnest($1::int[]) u`, [[A, B, C, D, E]]);
  const slug = (await q('SELECT slug FROM communities ORDER BY id LIMIT 1'))[0].slug;
  for (const u of [A, B]) await q(`INSERT INTO coin_ledger (user_id, reason, source_key, amount) VALUES ($1, 'dia', 'dia:2025-01-01', 1)`, [u]);
  for (const u of [B, C]) await q(`INSERT INTO messages (mission_id, sender_id, content, created_at) VALUES ($1, $2, 'oi', NOW() - INTERVAL '13 months')`, [cases['Duo há 12 meses e 1 dia'][0], u]);
  const screens = async () => {
    const out = { ranking: await get(`/communities/${slug}/ranking`, A) };
    for (const u of [A, B, C, D, E]) {
      out[`moedas ${u}`] = await get('/coins', u);
      out[`missões ${u}`] = (await get('/missions', u)).length;
    }
    // relapse_days são as marcas de «passei do limite», que saem.
    const { relapse_days: _, ...streak } = await get(`/checkins/${cases['concluída há 12 meses e 1 dia'][0]}/streak`, A);
    out.streak = streak;
    return out;
  };

  await t.test('antes: tudo preenchido', async () => {
    for (const [name, [id]] of Object.entries(cases)) {
      const r = await marks(id);
      // Desfazer o par pode já ter levado o contato (regra do fim do par).
      assert.ok(r.plano && r.quando && (r.dono || name.startsWith('par vencido')) && r.notas >= 2 && r.limites >= 1, name);
    }
  });

  await t.test('desligada: nada sai do banco', async () => {
    const before = await everything();
    for (const value of [undefined, '', 'true', 'off']) {
      if (value === undefined) delete process.env.OLD_DATA_CLEANUP;
      else process.env.OLD_DATA_CLEANUP = value;
      await runMissionContextSweep();
      assert.deepEqual(await everything(), before, String(value));
    }
    process.env.OLD_DATA_CLEANUP = 'on';
  });

  await t.test('nada além dos campos muda: ranking, título, moedas, sequência, check-ins e mensagens', async () => {
    const seen = await screens();
    // Se o ranking estivesse vazio, a comparação não provaria nada.
    assert.ok(JSON.stringify(seen.ranking).includes('Praticante'), JSON.stringify(seen.ranking));
    // Listar as missões tira a missão antiga da espera: volta para o caso.
    await q(`UPDATE missions SET status = 'waiting' WHERE id = $1`, [cases['esperando'][0]]);
    const rows = await skeleton();
    await runMissionContextSweep();
    assert.deepEqual(await skeleton(), rows);
    assert.deepEqual(await screens(), seen);
    await q(`UPDATE missions SET status = 'waiting' WHERE id = $1`, [cases['esperando'][0]]);
  });

  await t.test('cada caso: só sai o que terminou há mais de 12 meses', async () => {
    for (const [name, [id, expected]] of Object.entries(cases)) assert.deepEqual(await marks(id), expected, name);
  });

  await t.test('avisos: saem os de mais de 90 dias; volta e direction_switch ficam', async () => {
    for (const kind of KINDS) {
      const days = (await q('SELECT CURRENT_DATE - sent_on AS d FROM notification_log WHERE kind = $1 ORDER BY d', [kind])).map((r) => r.d);
      assert.deepEqual(days, ['volta', 'direction_switch'].includes(kind) ? [0, 89, 90, 91, 400] : [0, 89, 90], kind);
    }
  });

  await t.test('decisões, resultados e provas: só o que passou do prazo; suspensão em vigor fica', async () => {
    const now = await everything();
    assert.deepEqual(now.decisions.map((r) => r.id), stays.decisions);
    assert.deepEqual(now.outcomes.map((r) => r.id), stays.outcomes);
    assert.deepEqual(now.proofs.map((r) => r.terms_version).sort(), ['falta 1 hora', 'nova']);
  });

  await t.test('sem as tabelas da 036 e da 037: o resto roda, sem log e sem erro', async () => {
    const names = ['moderation_decisions', 'report_outcomes', 'acceptance_proofs'];
    for (const name of names) await q(`ALTER TABLE ${name} RENAME TO ${name}_fora`);
    const id = await mission(await person());
    const lines = logs.length;
    const counts = await sweepOldData(db);
    for (const name of names) await q(`ALTER TABLE ${name}_fora RENAME TO ${name}`);
    assert.deepEqual([counts.decisoes, counts.resultados_de_denuncias, counts.provas_vencidas], [0, 0, 0]);
    assert.ok(logs.slice(lines).every((l) => !l.includes('falhou')));
    assert.deepEqual(await marks(id), EMPTY);
  });

  await t.test('rodar de novo não muda nada', async () => {
    const before = await everything();
    const counts = await sweepOldData(db);
    assert.ok(Object.values(counts).every((n) => n === 0), JSON.stringify(counts));
    assert.deepEqual(await everything(), before);
  });

  await t.test('um passo com erro não para os outros nem sobe', async () => {
    await q('BEGIN');
    // Só o plano de vontade falha, como se o banco recusasse aquela coluna.
    await q(`CREATE FUNCTION recusa() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'plano-vontade recusado'; END $f$`);
    await q('CREATE TRIGGER recusa BEFORE UPDATE OF urge_plan ON missions FOR EACH ROW EXECUTE FUNCTION recusa()');
    await q('COMMIT');
    const id = await mission(await person(), { partner: await person(), mode: 'parceiro' });
    await notice('chat', 200);
    await decision(100, ['deleted', OLD, null]);
    await outcome(100, OLD);
    await proof('vencida', '-1 days');
    const counts = await sweepOldData(db).finally(() => q('DROP FUNCTION recusa() CASCADE'));
    assert.equal(counts.plano_de_vontade, 0);
    for (const [step, n] of Object.entries(counts)) if (step !== 'plano_de_vontade') assert.ok(n > 0, step);
    assert.deepEqual(await marks(id), { ...EMPTY, plano: true });
    assert.ok(logs.includes('Limpeza dos dados antigos falhou (plano_de_vontade): P0001'));
    // Na hora seguinte, o que faltou sai.
    await sweepOldData(db);
    assert.deepEqual(await marks(id), EMPTY);
  });

  await t.test('missão vencida há mais de 12 meses: não aceita registro, e o texto novo sai na rodada seguinte', async () => {
    const H = await person();
    const id = await mission(H, { status: 'active' });
    const send = async (method, p, body) => (await fetch(`http://127.0.0.1:${server.address().port}/api${p}`, {
      method, body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt.sign({ userId: H, pv: 0 }, process.env.JWT_SECRET)}` }
    })).status;
    await sweepOldData(db);
    assert.equal(await send('POST', '/checkins', { mission_id: id, note: 'li dez paginas', relapse: false }), 400);
    assert.equal(await send('POST', '/porta-aberta', { mission_id: id, contact: 'contato' }), 400);
    assert.deepEqual(await marks(id), EMPTY);
    assert.equal(await send('PATCH', `/missions/${id}/commitment-window`, { commitment_window: 'de noite' }), 200);
    assert.deepEqual(await marks(id), { ...EMPTY, quando: true });
    await sweepOldData(db);
    assert.deepEqual(await marks(id), EMPTY);
    // Encerrar depois da data final grava a hora da saída: os 12 meses contam dela.
    const late = await mission(H, { status: 'active' });
    assert.equal(await send('POST', `/missions/${late}/abandon`, {}), 200);
    await sweepOldData(db);
    assert.deepEqual(await marks(late), FULL);
  });

  await t.test('nenhum aviso é reenviado depois da limpeza', async () => {
    let sent = 0;
    const push = mock.method(webpush, 'sendNotification', async () => { sent += 1; });
    t.after(() => push.mock.restore());
    const F = await person();
    await q(`UPDATE users SET reminders_opt_in = true, reminders_opt_in_at = NOW(), reminders_opt_in_version = 'teste' WHERE id = $1`, [F]);
    await q(`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES ($1, 'https://fcm.googleapis.com/x', 'k', 'a')`, [F]);
    const id = await mission(F, { status: 'active', ago: null });
    const noon = new Date(new Date().toISOString().slice(0, 10) + 'T12:00:00Z');
    const remind = () => deliverRuleReminders({ id: F, reminderTime: '12:00', timezone: 'UTC' }, { id, user_id: F, direction: 'mais' }, noon, 'UTC');
    // Sumiu há muito tempo e já recebeu a mensagem de volta, há 400 dias.
    await notice('volta', 400, F, id);
    await sweepOldData(db);
    await remind();
    assert.equal(sent, 0);
    // Prova de que o teste mede: sem a linha, a mensagem sairia.
    await q(`DELETE FROM notification_log WHERE user_id = $1`, [F]);
    await remind();
    assert.equal(sent, 1);
    // O de hoje continua contando depois da limpeza: não repete.
    await sweepOldData(db);
    await remind();
    assert.equal(sent, 1);
  });

  await t.test('lote com limite, e linha em uso fica para depois sem esperar', async () => {
    const G = await person();
    const ids = [await mission(G), await mission(G), await mission(G)];
    const left = async () => (await q('SELECT COUNT(*)::int AS n FROM missions WHERE user_id = $1 AND urge_plan IS NOT NULL', [G]))[0].n;
    const one = await sweepOldData(db, { batchSize: 2, maxBatches: 1 });
    assert.equal(one.plano_de_vontade, 2);
    assert.equal(one.notas, 2);
    assert.equal(await left(), 1);
    const lastOne = (await q('SELECT id FROM missions WHERE user_id = $1 AND urge_plan IS NOT NULL', [G]))[0].id;
    await q('BEGIN');
    await q('SELECT 1 FROM missions WHERE id = $1 FOR UPDATE', [lastOne]);
    await sweepOldData(db);
    assert.equal(await left(), 1);
    await q('COMMIT');
    await sweepOldData(db);
    for (const id of ids) assert.deepEqual(await marks(id), EMPTY);
  });

  await t.test('o log só tem contagens e código', () => {
    const mine = logs.filter((l) => l.startsWith('Limpeza dos dados antigos'));
    assert.ok(mine.length > 0);
    for (const l of mine) assert.match(l, /^Limpeza dos dados antigos(: \{("[a-z_]+":\d+,?)+\}| falhou \(plano_de_vontade\): P0001)$/);
  });
});
