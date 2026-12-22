// ============================================
// NEXUS - Push Notifications
// Web Push API com VAPID + lembretes diarios.
// Quem escolheu horario: o principal sai nesse horario (fuso da pessoa),
// sempre com missao ativa. Os dois extras (alvo 13:00 e 20:30, entre
// 09:00 e 21:30) so saem sem check-in de hoje.
// O numero do dia e o do calendario: fuso gravado do lembrete, senao Lisboa.
// O varredor nao tem aparelho, entao nao le X-Timezone.
// Quem nao escolheu horario mantem as janelas antigas do relogio do servidor.
// O envio e so push: nao grava mensagem e nao conta no limite de chat.
// Dia livre (fora dos dias da missao escolhidos no contrato): nenhum
// lembrete, nem o principal nem os extras, na data local da pessoa.
// Escolhas de avisos (lib/notification-preferences.js, migração 009): todo
// push daqui é "lembrete da missão" e só sai para quem tem lembretes = sim.
// Novidades só saem pelo notify-all, para quem tem novidades = sim.
// ============================================

const express = require('express');
const webpush = require('web-push');
const { db } = require('../lib/db');
const auth = require('../middleware/auth');
const {
  CHECKED_IN_ON_LOCAL_DATE_SQL,
  getDueReminders,
  getLocalDateKey,
  isMissionDayOpen,
  resolveReminderSettings,
  MS_PER_DAY,
  buildSlotsByRule,
  getZonedParts,
  isInSlotWindow,
  ruleReminderCount
} = require('../lib/reminder-schedule');
const { missionDayContextFor, splitDoneDays } = require('../lib/mission-days');
const { allowedSqlFor, remindersAllowedSql } = require('../lib/notification-preferences');
const { sweepMissionContexts } = require('../lib/mission-context-cleanup');
const { avisosEmSilencio } = require('../lib/reminder-pause');
const { sweepFeedback } = require('./feedback');

const router = express.Router();

// Sem as três chaves, a biblioteca lançaria ao carregar a rota e o servidor
// cairia. O aviso na subida já diz o que falta; aqui só não configuramos.
// Os envios sem configuração são registrados e descartados sem derrubar nada.
const vapidConfigured = Boolean(
  process.env.VAPID_EMAIL && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY
);
if (process.env.NODE_ENV !== 'test' && vapidConfigured) {
  webpush.setVapidDetails(
    process.env.VAPID_EMAIL,
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

let reminderSchedulerStarted = false;
const reminderTimers = [];
let reminderSweepRunning = false;

router.get('/vapid-key', (req, res) => {
  res.json({ publicKey: process.env.VAPID_PUBLIC_KEY });
});

// Auditoria do Argos (30/11), itens 2 e 9:
// - o endpoint precisa ser https:// de um serviço de push conhecido (nada de
//   o servidor mandar POST para uma URL qualquer);
// - um endpoint é de UMA conta só: ao inscrever, sai o mesmo endpoint de
//   outra conta (aparelho compartilhado: o aviso de A não chega para B);
// - keys faltando: 400, não 500;
// - DELETE /subscribe apaga só o endpoint da própria pessoa (ao sair).
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com'];
const PUSH_HOST_SUFFIXES = ['.push.apple.com', '.notify.windows.com'];
const PUSH_ENDPOINT_MAX = 1000;
const PUSH_KEY_MAX = 200;
const SUBSCRIPTION_INVALID_MESSAGE = 'Não foi possível ativar os avisos neste aparelho. Tente de novo.';

function pushEndpointOk(value) {
  if (typeof value !== 'string' || !value || value.length > PUSH_ENDPOINT_MAX) return false;
  let url;
  try {
    url = new URL(value);
  } catch (err) {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function pushKeyOk(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= PUSH_KEY_MAX && /^[A-Za-z0-9_=-]+$/.test(value);
}

router.post('/subscribe', auth, async (req, res) => {
  const subscription = req.body && req.body.subscription;
  const userId = req.user.userId;

  if (!subscription || typeof subscription !== 'object' || !pushEndpointOk(subscription.endpoint)
    || !subscription.keys || typeof subscription.keys !== 'object'
    || !pushKeyOk(subscription.keys.p256dh) || !pushKeyOk(subscription.keys.auth)) {
    return res.status(400).json({ error: SUBSCRIPTION_INVALID_MESSAGE, code: 'invalid_subscription' });
  }

  let client;
  try {
    client = await db.connect();
    await client.query('BEGIN');
    // Trava por endpoint: duas contas no mesmo aparelho ao mesmo tempo não
    // ficam as duas com ele.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [subscription.endpoint]);
    await client.query(
      'DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id <> $2',
      [subscription.endpoint, userId]
    );
    await client.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, endpoint)
       DO UPDATE SET p256dh = $3, auth = $4`,
      [userId, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth]
    );
    await client.query('COMMIT');
    res.json({ success: true, message: 'Notificacoes ativadas.' });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    }
    res.status(500).json({ error: 'Erro ao registar subscricao.' });
  } finally {
    if (client) client.release();
  }
});

// Sair da conta: apaga só a inscrição desta pessoa neste aparelho.
router.delete('/subscribe', auth, async (req, res) => {
  const endpoint = req.body && req.body.endpoint;
  if (typeof endpoint !== 'string' || !endpoint || endpoint.length > PUSH_ENDPOINT_MAX) {
    return res.status(400).json({ error: SUBSCRIPTION_INVALID_MESSAGE, code: 'invalid_subscription' });
  }
  try {
    const result = await db.query(
      'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
      [req.user.userId, endpoint]
    );
    res.json({ removed: result.rowCount > 0 });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao remover subscricao.' });
  }
});

// kind: 'mission' (lembretes da missão, o padrão) ou 'news' (novidades).
// Em pausa (users.reminders_paused_until no futuro), nada sai.
// O banco só devolve as inscrições se a pessoa escolheu receber esse tipo:
// sem o sim, nada sai. Devolve quantos envios foram tentados.
async function sendNotification(userId, title, body, url = '/nexus/nexus-dashboard.html', { kind = 'mission' } = {}) {
  // Pausa de 24 h (crise ou botão) cala TODOS os avisos: lembretes, mensagem
  // do par, troca de missão e novidades (Isaac, 22/12). Sem conseguir ler a
  // pausa (fora a 027 ausente): silêncio. Sem log.
  if (await avisosEmSilencio(db, userId)) return 0;
  const allowed = allowedSqlFor(kind, 'u');
  let attempted = 0;
  try {
    const result = await db.query(
      `SELECT ps.endpoint, ps.p256dh, ps.auth
       FROM push_subscriptions ps
       JOIN users u ON u.id = ps.user_id
       WHERE ps.user_id = $1
         AND ${allowed}`,
      [userId]
    );

    const payload = JSON.stringify({ title, body, url });

    for (const sub of result.rows) {
      const subscription = {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.p256dh, auth: sub.auth }
      };

      try {
        attempted += 1;
        await webpush.sendNotification(subscription, payload);
      } catch (err) {
        if (err.statusCode === 410) {
          await db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [sub.endpoint]);
        }
      }
    }
  } catch (err) {
    console.error('Erro ao enviar notificacao:', (err && (err.code || err.name)) || 'unknown');
  }
  return attempted;
}

function buildReminderCopy(kind, mission, dayNumber, options = {}) {
  const cleanTitle = (mission.title || 'A missao').trim();
  const checkedInToday = options.checkedInToday === true;

  if (kind === 'main') {
    if (checkedInToday) {
      return {
        title: 'O lembrete do teu horario.',
        body: `${cleanTitle}: dia ${dayNumber} ja tem registo.`
      };
    }

    return {
      title: 'Hora do teu lembrete.',
      body: `${cleanTitle}: este e o horario que escolheste. Falta o registo do dia ${dayNumber}.`
    };
  }

  if (typeof kind === 'string' && kind.startsWith('extra_')) {
    return {
      title: 'Hoje ainda nao existe prova.',
      body: `${cleanTitle}: falta o teu registo no dia ${dayNumber}.`
    };
  }

  switch (kind) {
    case 'midday_recovery':
      return {
        title: 'Ontem ficou sem registro. Hoje ainda dá.',
        body: `${cleanTitle}: ainda cabe no dia ${dayNumber}. Volta antes da quebra virar padrao.`
      };
    case 'evening_recovery':
      return {
        title: 'Dois dias seguidos fazem padrao.',
        body: `${cleanTitle}: se hoje fechar vazio, a quebra ganha forma. Regista antes da noite fechar.`
      };
    case 'evening_nudge':
      return {
        title: 'O dia fecha sem registo.',
        body: `${cleanTitle}: ainda vais a tempo de defender o dia ${dayNumber}. Sem prova, hoje conta contra ti.`
      };
    case 'midday_nudge':
    default:
      return {
        title: 'Hoje ainda nao existe prova.',
        body: `${cleanTitle}: falta o teu registo no dia ${dayNumber}. Fecha o minimo antes de te afastares do ritmo.`
      };
  }
}

async function markReminderSent(userId, missionId, kind, sentOn = null) {
  if (sentOn) {
    await db.query(
      `INSERT INTO notification_log (user_id, mission_id, kind, sent_on)
       VALUES ($1, $2, $3, $4::date)
       ON CONFLICT (user_id, mission_id, kind, sent_on) DO NOTHING`,
      [userId, missionId, kind, sentOn]
    );
    return;
  }

  await db.query(
    `INSERT INTO notification_log (user_id, mission_id, kind)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id, mission_id, kind, sent_on) DO NOTHING`,
    [userId, missionId, kind]
  );
}

async function sentReminderKinds(userId, missionId, sentOn) {
  const result = sentOn
    ? await db.query(
      `SELECT kind
       FROM notification_log
       WHERE user_id = $1 AND mission_id = $2 AND sent_on = $3::date`,
      [userId, missionId, sentOn]
    )
    : await db.query(
      `SELECT kind
       FROM notification_log
       WHERE user_id = $1 AND mission_id = $2 AND sent_on = CURRENT_DATE`,
      [userId, missionId]
    );

  return result.rows.map(row => row.kind);
}

// N1 (21/12): avisos escolhidos pela regra. Texto neutro PROVISÓRIO (sem saúde,
// missão, dias ou falhas): a Lanterna aprova antes do PR 4.
const TEXTO_NEUTRO_TITULO = 'Um lembrete do Nexus.';
const TEXTO_NEUTRO_CORPO = 'Seu combinado de hoje continua aberto. Registre quando puder.';
const TEXTO_VOLTA_TITULO = 'O Nexus continua aqui.';
const TEXTO_VOLTA_CORPO = 'Sem culpa. Quando quiser voltar, é só abrir o app.';

// Silêncio 22h-8h com a hora local conferida no envio; nenhum aviso depois
// do registro de hoje (o site promete «se você ainda não tiver registrado»);
// nenhum aviso em dia difícil de HOJE; quem some recebe menos (3 dias) ou uma única volta (7 dias).
// O teto de 3 por dia é por PESSOA (user_id + dia), não por missão.
async function deliverRuleReminders(participant, mission, now, zone, todayDone = new Set()) {
  const dateKey = getLocalDateKey(now, zone);
  if (!dateKey) return;
  const partes = getZonedParts(now, zone);
  if (partes.hour >= 22 || partes.hour < 8) return;
  // Já registrou o dia de hoje da missão (pelo número do dia no fuso da
  // pessoa; o «registrar ontem» feito hoje não conta como hoje): nada sai.
  if (todayDone.has(Number(participant.id))) return;

  // Dia difícil: só o dia local de hoje.
  const dificil = await db.query(
    `SELECT 1 FROM checkins
     WHERE mission_id = $1 AND user_id = $2 AND is_difficult = true
       AND (created_at AT TIME ZONE $3)::date = $4::date
     LIMIT 1`,
    [mission.id, participant.id, zone, dateKey]
  );
  if (dificil.rows.length > 0) return;

  // Última atividade por abertura real (último login) ou check-in. NUNCA pelo
  // notification_log: senão o aviso contaria como atividade e a regra 3/7 dias
  // nunca dispararia.
  const atividade = await db.query(
    `SELECT GREATEST(
       COALESCE((SELECT MAX(created_at) FROM checkins WHERE user_id = $1), TIMESTAMPTZ 'epoch'),
       COALESCE((SELECT (to_jsonb(u)->>'last_login_at')::timestamptz FROM users u WHERE u.id = $1), TIMESTAMPTZ 'epoch')
     ) AS ultima`,
    [participant.id]
  );
  const ultima = atividade.rows[0] && atividade.rows[0].ultima ? new Date(atividade.rows[0].ultima) : null;
  const diasSemAbrir = ultima ? Math.floor((now.getTime() - ultima.getTime()) / MS_PER_DAY) : 0;
  const regra = ruleReminderCount({ diasSemAbrir, direcao: mission.direction });

  if (regra.volta) {
    // Uma vez só, para sempre: a própria linha 'volta' é a trava (dedupe).
    const jaVoltou = await db.query(
      `SELECT 1 FROM notification_log WHERE user_id = $1 AND kind = 'volta' LIMIT 1`,
      [participant.id]
    );
    if (jaVoltou.rows.length > 0) return;
    await sendNotification(participant.id, TEXTO_VOLTA_TITULO, TEXTO_VOLTA_CORPO);
    await markReminderSent(participant.id, mission.id, 'volta', dateKey);
    return;
  }

  // Teto por pessoa e dia (todas as missões contam).
  const enviadosHoje = await db.query(
    `SELECT COUNT(*)::int AS n FROM notification_log
     WHERE user_id = $1 AND sent_on = $2::date`,
    [participant.id, dateKey]
  );
  const totalHoje = enviadosHoje.rows[0] ? Number(enviadosHoje.rows[0].n) : 0;
  if (totalHoje >= 3) return;
  // Missão de parar: 1 por dia, contando tudo o que já saiu hoje.
  if (String(mission.direction || '').toLowerCase() === 'menos' && totalHoje >= 1) return;

  const habito = await db.query(
    `SELECT created_at FROM checkins WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [participant.id]
  );
  let horarioHabitual = '';
  if (habito.rows[0] && habito.rows[0].created_at) {
    const h = getZonedParts(new Date(habito.rows[0].created_at), zone);
    horarioHabitual = String(h.hour).padStart(2, '0') + ':' + String(h.minute).padStart(2, '0');
  }

  const jaEnviados = await sentReminderKinds(participant.id, mission.id, dateKey);
  const slots = buildSlotsByRule({
    userId: participant.id,
    dateKey,
    quantos: regra.quantos,
    horarioAntigo: participant.reminderTime,
    horarioHabitual,
    janelaDoContrato: mission.commitment_window || ''
  });
  const minutosAgora = partes.hour * 60 + partes.minute;
  for (const slot of slots) {
    if (jaEnviados.includes(slot.slot)) continue;
    if (!isInSlotWindow(minutosAgora, slot.minutes)) continue;
    await sendNotification(participant.id, TEXTO_NEUTRO_TITULO, TEXTO_NEUTRO_CORPO);
    await markReminderSent(participant.id, mission.id, slot.slot, dateKey);
    return;
  }
}

// N1 (21/12): ninguém escolhe mais horário. Conta antiga com horário
// escolhido e fuso válido entra no modo da regra já no agendador, sem
// gravar nada no banco; o horário antigo vira só a âncora do 1.º aviso
// (buildSlotsByRule, horarioAntigo). Horário sem fuso continua inválido
// (silêncio), como antes. Sem fuso e sem horário: legado, como antes.
function n1ReminderSettings(reminderTime, timezone) {
  const settings = resolveReminderSettings(reminderTime, timezone);
  if (settings.mode === 'chosen') return { mode: 'regra', zone: settings.zone };
  return settings;
}

async function deliverDueReminders(participant, mission, now, dayNumber, todayDone, yesterdayDone, isMissionDay = () => true) {
  // Pausa de 24 h (crise ou botão): nada sai até acabar; volta sozinho.
  // Sem conseguir ler a pausa (fora a 027 ausente): silêncio nesta rodada.
  if (await avisosEmSilencio(db, participant.id, now)) return;
  const settings = n1ReminderSettings(participant.reminderTime, participant.timezone);
  if (settings.mode === 'invalid') return;

  if (settings.mode === 'regra') {
    await deliverRuleReminders(participant, mission, now, settings.zone, todayDone);
    return;
  }

  // Ontem livre nao e falta: o aviso de recuperacao ("Ontem ficou sem registro") so sai
  // quando ontem era dia da missao.
  const missedYesterday = dayNumber > 1
    && isMissionDay(dayNumber - 1)
    && !yesterdayDone.has(Number(participant.id));
  let checkedInToday = false;
  let sentOn = null;

  if (settings.mode === 'chosen') {
    sentOn = getLocalDateKey(now, settings.zone);
    if (!sentOn) return;

    const checked = await db.query(CHECKED_IN_ON_LOCAL_DATE_SQL, [
      mission.id,
      participant.id,
      settings.zone,
      sentOn
    ]);
    checkedInToday = checked.rows.length > 0;
  } else {
    checkedInToday = todayDone.has(Number(participant.id));
  }

  const due = getDueReminders({
    now,
    reminderTime: settings.mode === 'chosen' ? settings.clock : null,
    timezone: settings.mode === 'chosen' ? settings.zone : null,
    hasActiveMission: true,
    checkedInToday,
    missedYesterday,
    alreadySent: await sentReminderKinds(participant.id, mission.id, sentOn)
  });

  for (const item of due) {
    const copy = buildReminderCopy(item.slot, mission, dayNumber, { checkedInToday });
    // So push. Nao entra em messages nem no assistente, entao nao conta no limite de chat.
    await sendNotification(participant.id, copy.title, copy.body);
    await markReminderSent(participant.id, mission.id, item.slot, item.localDate);
  }
}

function missionDayFor(participant, mission, now) {
  const settings = n1ReminderSettings(participant.reminderTime, participant.timezone);
  if (settings.mode === 'invalid') return null;

  // Sem cabeçalho nesta rotina. Fuso gravado, senão Lisboa.
  const ctx = missionDayContextFor(mission, participant.reminderTime, participant.timezone, now, null);
  const { dayNumber, isMissionDay } = ctx;
  if (!isMissionDayOpen(dayNumber, mission.duration_days)) return null;
  if (!isMissionDay(dayNumber)) return null;
  return { dayNumber, isMissionDay, zone: ctx.zone };
}

async function runReminderSweep(now = new Date()) {
  if (reminderSweepRunning) return;
  reminderSweepRunning = true;

  try {
    // mission_weekdays via to_jsonb: NULL (todos os dias) enquanto a
    // migracao 004 nao estiver aplicada, sem quebrar a consulta.
    const missionsRes = await db.query(`
      SELECT
        m.id,
        m.title,
        m.mode,
        m.started_at,
        m.duration_days,
        to_jsonb(m) -> 'mission_weekdays' AS mission_weekdays,
        m.user_id,
        m.partner_id,
        m.direction,
        m.commitment_window,
        to_char(u1.reminder_time, 'HH24:MI') AS user_reminder_time,
        u1.timezone AS user_timezone,
        ${remindersAllowedSql('u1')} AS user_reminders_on,
        to_char(u2.reminder_time, 'HH24:MI') AS partner_reminder_time,
        u2.timezone AS partner_timezone,
        ${remindersAllowedSql('u2')} AS partner_reminders_on
      FROM missions m
      JOIN users u1 ON u1.id = m.user_id
      LEFT JOIN users u2 ON u2.id = m.partner_id
      WHERE m.status = 'active' AND m.started_at IS NOT NULL
    `);

    for (const mission of missionsRes.rows) {
      // Só quem tem lembretes = sim (antes da 009: como antes). Quem não
      // quer lembrete nem é avaliado: nada é enviado nem marcado como enviado.
      const participants = [
        mission.user_reminders_on === true ? {
          id: mission.user_id,
          reminderTime: mission.user_reminder_time,
          timezone: mission.user_timezone
        } : null,
        mission.partner_id && mission.partner_reminders_on === true ? {
          id: mission.partner_id,
          reminderTime: mission.partner_reminder_time,
          timezone: mission.partner_timezone
        } : null
      ].filter(Boolean);

      const active = [];
      for (const participant of participants) {
        const day = missionDayFor(participant, mission, now);
        if (day == null) continue;
        active.push({ participant, dayNumber: day.dayNumber, isMissionDay: day.isMissionDay });
      }
      if (active.length === 0) continue;

      const dayNumbers = [...new Set(active.flatMap((item) => [
        item.dayNumber,
        Math.max(item.dayNumber - 1, 1),
        Math.max(item.dayNumber - 2, 1)
      ]))];
      const placeholders = dayNumbers.map((_, index) => `$${index + 2}`).join(', ');
      const checkinsRes = await db.query(
        `SELECT user_id, day_number, created_at,
                (to_jsonb(checkins)->>'logged_late')::boolean AS logged_late
         FROM checkins
         WHERE mission_id = $1 AND completed = true AND day_number IN (${placeholders})`,
        [mission.id, ...dayNumbers]
      );

      for (const item of active) {
        const todayDone = new Set(
          checkinsRes.rows
            .filter(row => Number(row.day_number) === item.dayNumber)
            .map(row => Number(row.user_id))
        );
        const yesterdayDone = new Set();
        const userIds = new Set(checkinsRes.rows.map(row => Number(row.user_id)));
        for (const userId of userIds) {
          const rows = checkinsRes.rows.filter(row => Number(row.user_id) === userId);
          const { forMisses } = splitDoneDays(rows, mission.started_at, item.zone, item.dayNumber);
          if (item.dayNumber > 1 && forMisses.has(item.dayNumber - 1)) yesterdayDone.add(userId);
        }

        try {
          await deliverDueReminders(
            item.participant,
            mission,
            now,
            item.dayNumber,
            todayDone,
            yesterdayDone,
            item.isMissionDay
          );
        } catch (err) {
          console.error('Erro ao avaliar lembrete:', err.message);
        }
      }
    }
  } catch (err) {
    console.error('Erro no motor de lembretes:', err);
  } finally {
    reminderSweepRunning = false;
  }
}

function startReminderScheduler() {
  if (reminderSchedulerStarted) return;
  reminderSchedulerStarted = true;

  reminderTimers.push(setTimeout(runReminderSweep, 20000));
  reminderTimers.push(setInterval(runReminderSweep, 15 * 60 * 1000));
  // Mesma rotina, outro trabalho: apaga o contexto de missões terminadas
  // (decisão de 01/12; lib/mission-context-cleanup). De hora em hora.
  reminderTimers.push(setTimeout(runMissionContextSweep, 30000));
  reminderTimers.push(setInterval(runMissionContextSweep, 60 * 60 * 1000));
}

let contextSweepRunning = false;
async function runMissionContextSweep() {
  if (contextSweepRunning) return;
  contextSweepRunning = true;
  try {
    await sweepMissionContexts(db);
    // O prazo de 180 dias das opiniões (Parte 8, 14/12): a Política promete,
    // então a limpeza também corre de hora em hora, sem depender de envios.
    await sweepFeedback(db);
  } catch (err) {
    console.error('Erro na limpeza do contexto das missões:', err && err.code ? err.code : 'erro');
  } finally {
    contextSweepRunning = false;
  }
}

// Para os lembretes no desligamento (antes de fechar o Pool).
function stopReminderScheduler() {
  for (const timer of reminderTimers) clearTimeout(timer);
  reminderTimers.length = 0;
  reminderSchedulerStarted = false;
}

// /checkin e /message: só o app antigo (nexus/) chamava. O nexus-v2 não usa
// (conferido no main do site, 30/11). Mandavam push ao par com texto e nome
// vindos do corpo, sem bloqueio, filtro de crise nem limite (auditoria do
// Argos, item 5). Desligadas: 410, sem consultar nada nem enviar push.
const OLD_ROUTE_GONE_MESSAGE = 'Esta rota foi desativada.';
router.post('/checkin', auth, (req, res) => {
  res.status(410).json({ error: OLD_ROUTE_GONE_MESSAGE, code: 'gone' });
});

router.post('/message', auth, (req, res) => {
  res.status(410).json({ error: OLD_ROUTE_GONE_MESSAGE, code: 'gone' });
});

if (process.env.NODE_ENV !== 'test') {
  startReminderScheduler();
}

module.exports = { router, sendNotification, runReminderSweep, runMissionContextSweep, stopReminderScheduler, buildReminderCopy, deliverRuleReminders };
