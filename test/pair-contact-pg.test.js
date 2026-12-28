// Contatos da Porta Aberta no fim do par, com as rotas e o Postgres DE VERDADE
// (local e descartável). Pulado sem PAIR_CONTACT_TEST_DATABASE_URL apontando
// para um banco LOCAL chamado nexus_pair_contact_test (o teste APAGA o esquema
// dele). Só dados falsos.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const dbUrl = process.env.PAIR_CONTACT_TEST_DATABASE_URL || '';
const localTestDb = /nexus_pair_contact_test/.test(dbUrl)
  && /localhost|127\.0\.0\.1|\/var\/run\/postgresql|host=\//.test(dbUrl);
const repoRoot = path.join(__dirname, '..');
const SENHA = 'senha-falsa';

test('Postgres: contatos da Porta Aberta no fim do par', {
  skip: localTestDb ? false : 'Defina PAIR_CONTACT_TEST_DATABASE_URL para um Postgres local descartável (nexus_pair_contact_test).',
  timeout: 90000
}, async (t) => {
  const { Client } = require('pg');
  const admin = new Client({ connectionString: dbUrl });
  await admin.connect();
  t.after(() => admin.end());
  const q = async (sql, p) => (await admin.query(sql, p)).rows;
  await q('DROP SCHEMA IF EXISTS public CASCADE');
  await q('CREATE SCHEMA public');
  for (const f of fs.readdirSync(path.join(repoRoot, 'migrations')).filter((n) => /^\d{3}_.*\.sql$/.test(n)).sort()) {
    execFileSync('psql', [dbUrl, '--no-psqlrc', '-v', 'ON_ERROR_STOP=1', '-q', '-c', 'SET client_min_messages TO warning',
      '-f', path.join(repoRoot, 'migrations', f)], { stdio: ['ignore', 'pipe', 'pipe'] });
  }
  process.env.DATABASE_URL = dbUrl;
  process.env.DATABASE_SSL = 'disable';
  process.env.JWT_SECRET = 'teste-apenas-local';
  process.env.NODE_ENV = 'test';
  const jwt = require('jsonwebtoken');
  const bcrypt = require('bcryptjs');
  const express = require('express');
  const { db } = require('../lib/db');
  t.after(() => db.end());
  const app = express();
  app.use(express.json());
  app.use('/api/users', require('../routes/users'));
  app.use('/api/missions', require('../routes/missions'));
  app.use('/api/messages', require('../routes/messages'));
  app.use('/api/porta-aberta', require('../routes/porta-aberta'));
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  async function call(method, p, user, body) {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, {
      method,
      headers: { Authorization: `Bearer ${jwt.sign({ userId: user }, process.env.JWT_SECRET)}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: r.status, body: await r.json() };
  }
  const hash = await bcrypt.hash(SENHA, 4);
  let n = 0;
  async function pessoa() {
    n += 1;
    await q(`INSERT INTO users (id, username, email, password, adult_confirmed_at) VALUES ($1, $2, $3, $4, NOW())`,
      [n, `falso${n}`, `falso${n}@exemplo.test`, hash]);
    return n;
  }
  const missao = async (dono, par, mode, status) => (await q(
    `INSERT INTO missions (user_id, partner_id, title, category, mode, status, started_at, pair_started_at, ends_at)
     VALUES ($1, $2, 'Meu app', 'habito', $3, $4, NOW() - INTERVAL '3 days', NOW() - INTERVAL '1 day', NOW() + INTERVAL '27 days')
     RETURNING id`, [dono, par, mode, status]))[0].id;
  const contatos = async (id) => {
    const [m] = await q('SELECT user_contact, partner_contact FROM missions WHERE id = $1', [id]);
    return m && [m.user_contact, m.partner_contact];
  };
  const abrir = async (quem, id, texto) => {
    const r = await call('POST', '/api/porta-aberta', quem, { mission_id: id, contact: texto });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const excluir = async (quem) => assert.equal((await call('DELETE', '/api/users/me', quem, { password: SENHA })).status, 200);

  // A concluiu; B ainda faz a sua. Os dois abriram a porta na missão de A.
  async function duasMissoes(mode) {
    const [a, b] = [await pessoa(), await pessoa()];
    const ma = await missao(a, b, mode, 'completed');
    const mb = await missao(b, a, mode, 'active');
    await q("INSERT INTO mission_matches (mission_a_id, mission_b_id, mode, started_at) VALUES ($1, $2, $3, NOW() - INTERVAL '1 day')", [ma, mb, mode]);
    await abrir(a, ma, 'contato-a');
    assert.equal((await abrir(b, ma, 'contato-b')).partner_contact, 'contato-a');
    return { a, b, ma, mb };
  }
  const SAIDAS = {
    abandonar: ({ b, mb }) => call('POST', `/api/missions/${mb}/abandon`, b, {}),
    'seguir solo': ({ b, mb }) => call('POST', `/api/missions/${mb}/continue-solo`, b, {}),
    'bloquear (quem concluiu)': ({ a, ma }) => call('POST', `/api/messages/${ma}/block`, a, {}),
    'bloquear (o par)': ({ b, mb }) => call('POST', `/api/messages/${mb}/block`, b, {}),
    'excluir a conta': ({ b }) => call('DELETE', '/api/users/me', b, { password: SENHA })
  };
  for (const [nome, sair] of Object.entries(SAIDAS)) {
    await t.test(`duas missões, ${nome}`, async () => {
      for (const mode of ['rival', 'parceiro']) {
        const outro = await duasMissoes(mode);
        const par = await duasMissoes(mode);
        const r = await sair(par);
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.deepEqual(await contatos(par.ma), [mode === 'rival' ? null : 'contato-a', null], mode);
        // Outro par não muda.
        assert.deepEqual(await contatos(outro.ma), ['contato-a', 'contato-b']);
        assert.equal((await call('GET', `/api/porta-aberta/${par.ma}`, par.a)).body.both_open ?? null, null);
      }
    });
  }

  await t.test('contatos nas duas missões, as duas concluídas: bloquear limpa as duas', async () => {
    const { a, b, ma, mb } = await duasMissoes('rival');
    await q("UPDATE missions SET status = 'completed' WHERE id = $1", [mb]);
    await abrir(a, mb, 'contato-a');
    await abrir(b, mb, 'contato-b');
    // Só concluir não encerra o par: tudo fica até alguém encerrar.
    assert.deepEqual([await contatos(ma), await contatos(mb)], [['contato-a', 'contato-b'], ['contato-b', 'contato-a']]);
    assert.equal((await call('POST', `/api/messages/${ma}/block`, a, {})).status, 200);
    assert.deepEqual([await contatos(ma), await contatos(mb)], [[null, null], [null, null]]);
  });

  await t.test('uma missão só: no Duo sai o do par e fica o do dono; no Rival antigo saem os dois', async () => {
    for (const mode of ['parceiro', 'rival']) {
      const doDono = mode === 'rival' ? null : 'contato-dono';
      const doPar = mode === 'rival' ? null : 'contato-par';
      for (const [quem, fim, status, esperado] of [
        ['par', 'block', 'completed', [doDono, null]], ['dono', 'block', 'completed', [doDono, null]],
        ['par', 'excluir', 'completed', [doDono, null]], ['dono', 'excluir', 'completed', [doPar, null]],
        ['par', 'abandon', 'active', [doDono, null]], ['dono', 'abandon', 'active', [doPar, null]],
        ['dono', 'continue-solo', 'active', [doDono, null]], ['par', 'continue-solo', 'active', [doPar, null]]
      ]) {
        const p = { dono: await pessoa(), par: await pessoa() };
        const id = await missao(p.dono, p.par, mode, status);
        await q("UPDATE missions SET user_contact = 'contato-dono', partner_contact = 'contato-par' WHERE id = $1", [id]);
        if (fim === 'excluir') await excluir(p[quem]);
        else {
          const rota = fim === 'block' ? `/api/messages/${id}/block` : `/api/missions/${id}/${fim}`;
          assert.equal((await call('POST', rota, p[quem], {})).status, 200);
        }
        assert.deepEqual(await contatos(id), esperado, `${mode} ${quem} ${fim}`);
      }
    }
  });

  await t.test('conta excluída depois do par encerrado', async () => {
    // Encerrado pela rota: nada sobra antes nem depois.
    const novo = await duasMissoes('rival');
    await SAIDAS['seguir solo'](novo);
    await excluir(novo.b);
    assert.deepEqual(await contatos(novo.ma), [null, null]);
    // Dado antigo: o contato ficou na missão. Sai com a conta de quem o deixou,
    // o último par, e não com a de um par anterior.
    const velho = await duasMissoes('rival');
    await q('UPDATE missions SET partner_id = NULL, mode = $2 WHERE id = ANY($1::int[])', [[velho.ma, velho.mb], 'solo']);
    await q("UPDATE mission_matches SET status = 'ended', ended_at = NOW() WHERE mission_a_id = $1", [velho.ma]);
    const anterior = await pessoa();
    const mAnterior = await missao(anterior, null, 'solo', 'completed');
    await q(`INSERT INTO mission_matches (mission_a_id, mission_b_id, mode, status, started_at, ended_at)
             VALUES ($1, $2, 'rival', 'ended', NOW() - INTERVAL '3 days', NOW() - INTERVAL '2 days')`, [velho.ma, mAnterior]);
    await excluir(anterior);
    assert.deepEqual(await contatos(velho.ma), ['contato-a', 'contato-b']);
    await excluir(velho.b);
    assert.deepEqual(await contatos(velho.ma), ['contato-a', null]);
  });

  await t.test('negado: o par acaba enquanto o contato está sendo gravado', async () => {
    const par = await duasMissoes('rival');
    await q('BEGIN');
    await q("UPDATE missions SET partner_id = NULL, mode = 'solo', partner_contact = NULL WHERE id = $1", [par.ma]);
    const gravando = call('POST', '/api/porta-aberta', par.b, { mission_id: par.ma, contact: 'de novo' });
    let esperando = false;
    for (let i = 0; i < 100 && !esperando; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
      esperando = (await q("SELECT 1 FROM pg_locks WHERE NOT granted")).length > 0;
    }
    await q('COMMIT');
    assert.equal(esperando, true);
    assert.equal((await gravando).status, 404);
    assert.deepEqual(await contatos(par.ma), ['contato-a', null]);
  });

  await t.test('negado: depois do fim, quem saiu não grava nem lê o contato', async () => {
    const par = await duasMissoes('rival');
    await SAIDAS['seguir solo'](par);
    assert.equal((await call('POST', '/api/porta-aberta', par.b, { mission_id: par.ma, contact: 'de novo' })).status, 404);
    assert.equal((await call('GET', `/api/porta-aberta/${par.ma}`, par.b)).status, 404);
    assert.deepEqual(await contatos(par.ma), [null, null]);
  });
});
