// ============================================
// NEXUS — Aviso à pessoa: há uma decisão sobre a conta dela (migração 038)
// ⚠️ dados pessoais (e-mail)
//
// A equipe (ou o automático) escondeu ou apagou algo, ou a equipe suspendeu a
// conta: a pessoa recebe um e-mail curto dizendo que há uma decisão e onde ver. O
// motivo já está em Ajustes › Decisões sobre sua conta desde a mesma hora.
// Artigo 17 do Regulamento dos Serviços Digitais: avisar até a data da medida.
//
// O texto é fixo: nunca a medida, a regra, o conteúdo, a missão nem que houve
// denúncia. O link abre a tela e não leva token.
//
// Quando roda: logo depois do COMMIT e da resposta, e na rotina de hora em hora
// (routes/notifications.js), que tenta de novo o que ficou, também ao reiniciar.
// Uma falha aqui nunca desfaz nem atrasa a medida.
//
// Quem recebe: só e-mail CONFIRMADO (028), como o «esqueci a senha». Sem
// confirmar, o endereço pode ser de um estranho; a decisão continua no app, e
// quem confirma dentro do prazo ainda recebe.
//
// Um e-mail por pessoa: leva todas as decisões pendentes dela. Depois de um
// e-mail, o seguinte espera 1 hora, para a equipe tratar vários itens da mesma
// pessoa sem gastar a cota. Das 22h em diante (Lisboa) espera só 15 minutos, e um
// temporizador tenta de novo o que ficou. Às 23h58, uma última rodada sem espera:
// tem de sair no mesmo dia. O temporizador fica na memória; se o servidor
// reiniciar, a rodada da subida o arma de novo. Limite: a decisão dos 2 últimos
// minutos, para quem acabou de receber outro, sai depois da meia-noite.
//
// O e-mail NÃO espera a pausa de avisos de 24 h depois de um sinal de crise, e é
// igual para todos: a lei pede o aviso até a data da medida, e a pausa vale para os
// avisos do aparelho. Decisão do dono do projeto em 29/12/2026.
//
// Nunca dois iguais: uma rodada por vez no banco (trava consultiva, solta sozinha
// se o servidor cair) e a marca só depois do envio. Se o e-mail saiu e a marca não
// (queda, sem resposta), a nova tentativa leva a mesma Idempotency-Key, e o Resend
// não envia de novo por 24 h (resend.com/docs/dashboard/emails/idempotency-keys).
//
// Prazo: desiste depois de GIVE_UP. Três dias passam por um fim de semana com o
// Resend fora e por duas viradas da cota; mais que isso, o e-mail falaria de algo
// velho que a pessoa já vê no app. As que vencem recebem -infinity na marca e vão
// uma vez para o log, só a contagem.
//
// Sem RESEND_API_KEY, sem a 036 ou sem a 038: não envia e nada quebra. No log, só
// contagens e códigos.
// ============================================
const { createHmac } = require('crypto');
const { db } = require('./db');
const { sendEmail, emailConfigured } = require('./email');
const { consumeDecisionSend, giveBackDecisionSend } = require('./email-limits');
const { CONTACT_EMAIL } = require('./suspension');

const GIVE_UP = '3 days';
const DAY_WAIT = 60; // minutos entre dois e-mails à mesma pessoa
const NIGHT_WAIT = 15; // das 22h em diante
const LAST_CALL = 23 * 60 + 58;
const MAX_PEOPLE = 50; // por rodada; a cota do dia para bem antes
const LOCK_NAME = 'nexus:aviso-de-decisao';
const DECISIONS_PAGE = 'https://nexusnew.lol/nexus-v2/decisoes.html';

// PROPOSTA de texto, para o sim do dono do projeto. Vale para a equipe e para o
// automático: não diz quem decidiu.
const SUBJECT = 'Aviso sobre sua conta no Nexus';
const LINES = Object.freeze([
  'Olá. Há uma decisão no Nexus sobre sua conta ou sobre algo que você publicou ou enviou.',
  'Para ver o que foi feito, o motivo e como contestar, abra o Nexus e vá em Ajustes › Decisões sobre sua conta.',
  `Se não conseguir entrar, escreva para ${CONTACT_EMAIL}.`
]);
const LINK_TEXT = 'Abrir as decisões';
const MESSAGE = Object.freeze({
  subject: SUBJECT,
  html: `<!doctype html>
<html lang="pt-BR"><body style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#111;">
<p>${LINES[0]}</p>
<p>${LINES[1]}</p>
<p><a href="${DECISIONS_PAGE}">${LINK_TEXT}</a></p>
<p>${LINES[2]}</p>
</body></html>`,
  text: `${LINES[0]}\n\n${LINES[1]}\n\n${DECISIONS_PAGE}\n\n${LINES[2]}\n`
});

// A próxima pessoa, quem espera há mais tempo primeiro. Lida logo antes de cada
// envio: o que foi desfeito, e a conta que saiu, já não aparecem.
// $1 quem já foi tentado nesta rodada; $2 minutos de espera depois do último e-mail.
const NEXT_SQL = `
  SELECT d.user_id, u.email, array_agg(d.id ORDER BY d.id) AS ids
  FROM moderation_decisions d JOIN users u ON u.id = d.user_id
  WHERE d.notified_at IS NULL AND d.reverted_at IS NULL
    AND d.decided_at > NOW() - INTERVAL '${GIVE_UP}'
    AND (to_jsonb(u) ->> 'email_verified_at') IS NOT NULL
    AND d.user_id <> ALL($1::int[])
    AND NOT EXISTS (
      SELECT 1 FROM moderation_decisions r
      WHERE r.user_id = d.user_id AND r.notified_at > NOW() - make_interval(mins => $2::int))
  GROUP BY d.user_id, u.email
  ORDER BY MIN(d.decided_at), d.user_id
  LIMIT 1`;
const MARK_SQL = 'UPDATE moderation_decisions SET notified_at = NOW() WHERE id = ANY($1::int[])';
// Passou do prazo sem e-mail. A marca faz cada uma ir para o log uma vez só.
const EXPIRE_SQL = `
  UPDATE moderation_decisions d SET notified_at = '-infinity'
  WHERE d.notified_at IS NULL AND d.reverted_at IS NULL AND d.decided_at <= NOW() - INTERVAL '${GIVE_UP}'
  RETURNING (SELECT (to_jsonb(u) ->> 'email_verified_at') IS NOT NULL FROM users u WHERE u.id = d.user_id) AS confirmed`;

// O problema é só desta pessoa (endereço recusado, chave repetida): segue para a
// próxima. Qualquer outra falha é do serviço, e a rodada para.
const ONLY_THIS_PERSON = /^http_(400|409|422)$/;
const MISSING_CODES = new Set(['42703', '42P01']);

const LISBON = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Lisbon', dateStyle: 'short', timeStyle: 'medium' });
// { day, minute }: o dia e o minuto do dia (com fração) em Lisboa.
function lisbonClock(at) {
  const [day, time] = LISBON.format(at).split(', ');
  const [h, m, s] = time.split(':').map(Number);
  return { day, minute: h * 60 + m + s / 60 };
}

let lastCallDay = null;

// Minutos de espera agora. Na primeira rodada depois das 23h58, nenhum.
function waitMinutes(at) {
  const { day, minute } = lisbonClock(at);
  if (minute < 22 * 60) return DAY_WAIT;
  if (minute < LAST_CALL || lastCallDay === day) return NIGHT_WAIT;
  lastCallDay = day;
  return 0;
}

// À noite: em quantos ms tentar de novo, sem passar das 23h58. Se já passou (a
// rodada demorou) e a última do dia não aconteceu, 1 s. De dia, ou depois da
// última: null (fica com a rotina de hora em hora).
function nightRetryMs(at) {
  const { day, minute } = lisbonClock(at);
  if (minute < 22 * 60 || lastCallDay === day) return null;
  if (minute >= LAST_CALL) return 1000;
  return Math.ceil(Math.min(NIGHT_WAIT, LAST_CALL - minute) * 60000) + 1000;
}

let nightTimer = null;

// Um temporizador só: o novo substitui o anterior.
function retryTonight(options) {
  clearTimeout(nightTimer);
  const ms = nightRetryMs(options.now());
  if (ms !== null) nightTimer = setTimeout(() => { sendDecisionNotices(options); }, ms).unref();
}

// A mesma tentativa, a mesma chave. É um resumo: não diz a pessoa nem a decisão.
const idempotencyKey = ({ user_id: userId, email, ids }) => 'decisao-' + createHmac('sha256', String(process.env.JWT_SECRET))
  .update(`decision-notice:${userId}:${ids[ids.length - 1]}:${email}`).digest('hex');

async function round(options) {
  const { env, send, now } = options;
  const counts = { enviados: 0, falhou: 0 };
  const client = await db.connect();
  let broken;
  let locked = false;
  try {
    const got = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [LOCK_NAME]);
    // Outro servidor está enviando: o que sobrar fica para a próxima rodada.
    if (got.rows[0].ok !== true) {
      retryTonight(options);
      return;
    }
    locked = true;
    const expired = (await client.query(EXPIRE_SQL)).rows;
    if (expired.length) {
      counts.vencidas = expired.length;
      counts.vencidas_sem_email_confirmado = expired.filter((r) => r.confirmed !== true).length;
    }
    const wait = waitMinutes(now());
    const tried = [];
    // db.ending: o servidor está desligando; o resto fica para quando ele voltar.
    while (tried.length < MAX_PEOPLE && !db.ending) {
      const person = (await client.query(NEXT_SQL, [tried, wait])).rows[0];
      if (!person) break;
      if (!consumeDecisionSend(now()).ok) { counts.parou = 'cota'; break; }
      tried.push(person.user_id);
      const result = await send({ to: person.email, ...MESSAGE, idempotencyKey: idempotencyKey(person) }, { env });
      if (result.ok) {
        await client.query(MARK_SQL, [person.ids]);
        counts.enviados += 1;
        continue;
      }
      counts.falhou += 1;
      // Recusado: nada saiu, a cota volta. Sem resposta: pode ter saído, conta.
      if (/^http_/.test(result.reason)) giveBackDecisionSend(now());
      if (!ONLY_THIS_PERSON.test(result.reason)) { counts.parou = 'envio'; break; }
    }
    // Sobrou alguém (em espera ou com falha)? Com a cota cheia, só amanhã.
    if (counts.parou !== 'cota' && (await client.query(NEXT_SQL, [[], 0])).rows.length) retryTonight(options);
  } catch (err) {
    broken = err;
    throw err;
  } finally {
    // Também com erro: a rodada seguinte já encontra a trava solta. Se nem isto
    // der, a conexão é descartada, e a trava sai com ela.
    if (locked) {
      try {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK_NAME]);
      } catch (err) {
        broken = broken || err;
      }
    }
    client.release(broken);
    if (Object.values(counts).some(Boolean)) console.log('Aviso de decisão:', JSON.stringify(counts));
  }
}

let running = null;
let again = false;

async function run(options) {
  try {
    do {
      again = false;
      await round(options);
    } while (again);
  } catch (err) {
    if (!MISSING_CODES.has(err && err.code)) console.warn('Aviso de decisão não enviado:', (err && err.code) || 'erro');
  }
}

// Nunca lança. Uma rodada por vez: um pedido no meio dela faz mais uma no fim.
function sendDecisionNotices({ env = process.env, send = sendEmail, now = Date.now } = {}) {
  if (!emailConfigured(env)) return Promise.resolve();
  if (running) {
    again = true;
    return running;
  }
  running = run({ env, send, now }).finally(() => { running = null; });
  return running;
}

// Chamar logo depois do COMMIT: roda depois da resposta, e ninguém espera.
function noticeDecisionsAfterResponse() {
  setImmediate(() => { sendDecisionNotices(); });
}

module.exports = { sendDecisionNotices, noticeDecisionsAfterResponse, nightRetryMs, MESSAGE, LINES, DECISIONS_PAGE };
