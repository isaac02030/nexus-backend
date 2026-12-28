// ============================================
// NEXUS — Rotas de Utilizadores
// Registo e Login
// ============================================

const express  = require('express');
const bcrypt   = require('bcryptjs');
const { assinarSessao, PASSWORD_VERSION_SQL } = require('../lib/password-sessions');
const { db } = require('../lib/db');
const { validateReminderPayload, deviceTimezoneFromRequest } = require('../lib/reminder-schedule');
const { PAUSA_HORAS } = require('../lib/reminder-pause');
const { avatarSql, cleanAvatar, parseAvatarBody } = require('../lib/avatars');
const PAUSA_UNAVAILABLE_MESSAGE = 'Ainda não dá para pausar os avisos. Tente de novo mais tarde.';
const { checkAdult } = require('../lib/adult-age');
const { ACCOUNT_DELETION_LOCK_SQL, ACCOUNT_DELETION_TIMEOUT_SQL, deleteAccountData } = require('../lib/account-deletion');
const { saveAcceptanceProof } = require('../lib/acceptance-proof');
const { isAdmin } = require('../lib/admin');
const { denySuspended, suspendedSql, suspendedBody } = require('../lib/suspension');
const { recordLogin } = require('../lib/last-login');
const { lockedForSeconds, recordWrong, clearAttempts } = require('../lib/password-attempts');
const { consumeBlockListRead, consumeBlockListDelete } = require('../lib/block-list-limit');
const {
  HEALTH_CONSENT_VERSION,
  HEALTH_CONSENT_LOAD_ERROR,
  HEALTH_CONSENT_SAVE_ERROR,
  HEALTH_CONSENT_BODY_ERROR,
  HEALTH_CONSENT_UNAVAILABLE,
  healthConsentSelectSql,
  healthConsentPayload
} = require('../lib/health-consent');
const {
  NOTE_CONSENT_VERSION,
  NOTE_CONSENT_LOAD_ERROR,
  NOTE_CONSENT_SAVE_ERROR,
  NOTE_CONSENT_BODY_ERROR,
  consentSelectSql,
  consentPayload
} = require('../lib/note-consent');
const {
  LEGAL_SAVE_ERROR_MESSAGE,
  LEGAL_SELECT,
  checkAcceptance,
  errorBody: legalErrorBody,
  legalStatus
} = require('../lib/legal-acceptance');
const {
  NOTIFICATION_CHOICE_VERSION,
  PREFS_LOAD_ERROR,
  PREFS_SAVE_ERROR,
  PREFS_BODY_ERROR,
  KINDS: NOTIFICATION_KINDS,
  PREFS_SELECT,
  parsePrefsBody,
  prefsPayload
} = require('../lib/notification-preferences');
const router   = express.Router();

const REGISTER_UNAVAILABLE_MESSAGE = 'O cadastro não está disponível agora. Tente de novo mais tarde.';

// ============================================
// REGISTO
// POST /api/users/register
// Body: { username, email, password, birth_date: "AAAA-MM-DD",
//         terms_version, privacy_version }
//
// Aceite obrigatório (lib/legal-acceptance.js): as duas versões têm de ser
// as atuais do servidor. Sem aceite ou versão antiga: 400 e nada é criado.
// O banco guarda a versão e a hora do servidor (migração 008). Sem a 008,
// o INSERT falha (42703) e o cadastro responde 503 calmo, sem criar conta.
//
// Só maiores de 18. A data de nascimento serve só para conferir a idade:
// não é gravada nem logada. O banco guarda só adult_confirmed_at (a hora
// da confirmação). Menor de 18: 403 calmo e nada gravado.
// ============================================
router.post('/register', async (req, res) => {
  const { username, email, password } = req.body || {};

  // Validação básica
  if (!username || !email || !password) {
    return res.status(400).json({ error: 'Todos os campos são obrigatórios.' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password deve ter pelo menos 6 caracteres.' });
  }

  const adult = checkAdult(req.body.birth_date);
  if (!adult.ok) {
    return res.status(adult.status).json({
      error: adult.error,
      ...(adult.under_age ? { under_age: true } : {})
    });
  }

  const acceptance = checkAcceptance(req.body);
  if (!acceptance.ok) {
    return res.status(acceptance.status).json(legalErrorBody(acceptance));
  }

  try {
    // Encriptar a password (nunca guardamos em texto simples)
    const hash = await bcrypt.hash(password, 10);

    // Precisa da migração 006 (users.adult_confirmed_at). Sem ela, o
    // cadastro não abre (503 calmo): não criamos conta sem guardar a
    // confirmação de idade.
    // E da 008 (aceite): sem ela, também 503, sem criar conta.
    const result = await db.query(
      `INSERT INTO users (username, email, password, adult_confirmed_at,
                          terms_version, terms_accepted_at,
                          privacy_version, privacy_accepted_at)
       VALUES ($1, $2, $3, NOW(), $4, NOW(), $5, NOW())
       RETURNING id, username, email, bio, avatar_url, created_at, updated_at,
                 adult_confirmed_at IS NOT NULL AS adult_confirmed,
                 terms_version, terms_accepted_at, privacy_version, privacy_accepted_at`,
      [username, email, hash, acceptance.terms, acceptance.privacy]
    );

    const row = result.rows[0];
    const {
      terms_version: _tv, terms_accepted_at: _ta, privacy_version: _pv, privacy_accepted_at: _pa,
      ...user
    } = row;
    user.legal = legalStatus(row);

    // Cadastro feito: a hora de entrada (só a hora; falha aqui não barra a conta).
    // Não espera a gravação: a resposta sai na hora. O .catch evita rejeição
    // sem tratamento (recordLogin já registra o erro e não relança).
    recordLogin(db, row.id).catch(() => {});

    // Criar token JWT — é como um "cartão de identificação" digital.
    // Validade de 30 dias: acompanha o ciclo da missão, para o aviso e a
    // sessão não caírem no meio do caminho. Sem rota nova nem migração.
    const token = assinarSessao(user);

    res.status(201).json({ user, token });

  } catch (err) {
    // Erro de duplicado (email ou username já existe)
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Email ou username já está em uso.' });
    }
    if (err.code === '42703') {
      return res.status(503).json({ error: REGISTER_UNAVAILABLE_MESSAGE });
    }
    res.status(500).json({ error: 'Erro ao criar conta.' });
  }
});

// ============================================
// LOGIN
// POST /api/users/login
// Body: { email, password }
//
// Depois de 5 senhas erradas no mesmo e-mail, o login fica travado por
// 15 minutos (429 com Retry-After). A senha certa zera a contagem. A chave
// é o e-mail exatamente como foi digitado — o mesmo valor que vai ao banco —,
// então caixa diferente ou espaços nas pontas não travam a conta original.
// E-mail que não existe responde o mesmo 401 e também conta como tentativa;
// passa pelo bcrypt com um hash descartável para o tempo não entregar nada.
// O contador vive na memória do processo e zera se o servidor reiniciar.
// ============================================
const LOGIN_TOO_MANY_MESSAGE = 'Muitas tentativas com a senha errada. Tente de novo em 15 minutos.';

// Gerado uma vez ao carregar o módulo. Não é senha de nenhuma conta e não
// sai em log nem em resposta: só deixa o caminho "conta inexistente" levar
// o mesmo tempo que o caminho "senha errada".
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('texto-descartavel-sem-conta', 10);

function loginAttemptKey(email) {
  return `login:${String(email)}`;
}

function tooManyLogin(res, seconds) {
  res.set('Retry-After', String(seconds));
  return res.status(429).json({ error: LOGIN_TOO_MANY_MESSAGE, code: 'too_many_attempts' });
}
// Campos da pessoa que voltam no login e no /me (lista fechada).
const PUBLIC_USER_FIELDS = ['id', 'username', 'email', 'bio', 'avatar_url', 'created_at', 'updated_at', 'adult_confirmed'];

function publicUser(row) {
  const user = {};
  for (const field of PUBLIC_USER_FIELDS) user[field] = row[field] === undefined ? null : row[field];
  user.adult_confirmed = row.adult_confirmed === true;
  user.legal = legalStatus(row);
  return user;
}

router.post('/login', async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email e password são obrigatórios.' });
  }

  // Freio antes de consultar o banco: quem já está travado não gera leitura.
  const attemptKey = loginAttemptKey(email);
  const lockedBefore = lockedForSeconds(attemptKey);
  if (lockedBefore) return tooManyLogin(res, lockedBefore);

  try {
    // Lista fechada de campos (achado do Argos no PR 28): nada de
    // SELECT *, para coluna nova (consentimentos, aceites, lembretes) não
    // sair crua na resposta. A senha só serve para comparar e não volta.
    const result = await db.query(
      `SELECT id, username, email, password, bio, avatar_url, created_at, updated_at,
              (to_jsonb(users) ->> 'adult_confirmed_at') IS NOT NULL AS adult_confirmed,
              ${PASSWORD_VERSION_SQL} AS password_changed_ms,
              ${LEGAL_SELECT}
       FROM users
       WHERE email = $1`,
      [email]
    );

    const user = result.rows[0];

    // Mesmo erro e mesmo trabalho tanto para e-mail inexistente como para
    // senha errada. O hash descartável não pertence a nenhuma conta.
    const valid = await bcrypt.compare(password, user ? user.password : DUMMY_PASSWORD_HASH);

    // Segunda checagem: outra tentativa pode ter travado a conta enquanto
    // esperávamos o banco e o bcrypt (pedidos ao mesmo tempo).
    const lockedNow = lockedForSeconds(attemptKey);
    if (lockedNow) return tooManyLogin(res, lockedNow);

    if (!user || !valid) {
      const lockedAfter = recordWrong(attemptKey);
      if (lockedAfter) return tooManyLogin(res, lockedAfter);
      return res.status(401).json({ error: 'Credenciais inválidas.' });
    }

    // Senha certa: apaga a contagem desse e-mail.
    clearAttempts(attemptKey);

    // Login certo: grava só a hora (falha aqui não barra a entrada).
    // Não espera a gravação: a resposta sai na hora. O .catch evita rejeição
    // sem tratamento (recordLogin já registra o erro e não relança).
    recordLogin(db, user.id).catch(() => {});

    // Gerar novo token, com a versão da senha lida junto com o hash: se a
    // senha mudou durante o bcrypt, esta sessão já nasce recusada (028).
    const token = assinarSessao(user, user.password_changed_ms);

    // Os mesmos campos do /me. legal.needs_acceptance: o site mostra a
    // tela de reaceitação.
    res.json({ user: publicUser(user), token });

  } catch (err) {
    res.status(500).json({ error: 'Erro ao fazer login.' });
  }
});

// ============================================
// ATUALIZAR PERFIL
// PUT /api/users/profile
// Body: { username, bio }
// ============================================
const auth = require('../middleware/auth');

router.get('/me', auth, async (req, res) => {
  try {
    const result = await db.query(
      // adult_confirmed: false para contas antigas (de antes da idade no
      // cadastro) e também antes da migração 006 (to_jsonb não quebra).
      `SELECT id, username, email, bio, avatar_url, created_at, updated_at,
              (to_jsonb(users) ->> 'adult_confirmed_at') IS NOT NULL AS adult_confirmed,
              ${avatarSql('users')} AS avatar,
              (to_jsonb(users) ->> 'email_verified_at') IS NOT NULL AS email_verified,
              ${LEGAL_SELECT}
       FROM users
       WHERE id = $1`,
      [req.user.userId]
    );

    const row = result.rows[0];
    if (!row) {
      return res.status(404).json({ error: 'Utilizador nao encontrado.' });
    }

    // legal.needs_acceptance: true quando falta o aceite da versão atual
    // (conta antiga, versão nova ou antes da migração 008).
    const {
      terms_version: _tv, terms_accepted_at: _ta, privacy_version: _pv, privacy_accepted_at: _pa,
      ...user
    } = row;
    user.legal = legalStatus(row);
    user.avatar = cleanAvatar(row.avatar);
    // Só sim ou não; a hora da confirmação não sai (028; sem ela, false).
    user.email_verified = row.email_verified === true;
    // Só quando está suspensa: o texto e o código para o contato.
    if (req.suspended) user.suspension = suspendedBody(req.user.userId);
    res.json({ user });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao carregar sessao.' });
  }
});

router.get('/me/reminder', auth, async (req, res) => {
  try {
    /* N1 (21/12): o fuso do aparelho (x-timezone) é gravado quando ainda não
       há nenhum. Fuso inválido não grava; o que já está guardado não muda. */
    const doAparelho = deviceTimezoneFromRequest(req);
    const atual = await db.query(
      `SELECT to_char(reminder_time, 'HH24:MI') AS reminder_time, timezone
       FROM users
       WHERE id = $1`,
      [req.user.userId]
    );
    let user = atual.rows[0];
    if (!user) {
      return res.status(404).json({ error: 'Utilizador nao encontrado.' });
    }
    if (doAparelho && !user.timezone) {
      const gravado = await db.query(
        `UPDATE users SET timezone = $1, updated_at = NOW()
         WHERE id = $2 AND timezone IS NULL
         RETURNING to_char(reminder_time, 'HH24:MI') AS reminder_time, timezone`,
        [doAparelho, req.user.userId]
      );
      if (gravado.rows[0]) user = gravado.rows[0];
    }

    res.json({
      reminder_time: user.reminder_time,
      timezone: user.timezone || null
    });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao carregar o lembrete.' });
  }
});

router.put('/me/reminder', auth, async (req, res) => {
  const validation = validateReminderPayload(req.body);
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error });
  }

  try {
    const result = await db.query(
      `UPDATE users
       SET reminder_time = $1::time, timezone = $2, updated_at = NOW()
       WHERE id = $3
       RETURNING to_char(reminder_time, 'HH24:MI') AS reminder_time, timezone`,
      [validation.value.reminder_time, validation.value.timezone, req.user.userId]
    );

    const user = result.rows[0];
    if (!user) {
      return res.status(404).json({ error: 'Utilizador nao encontrado.' });
    }

    res.json({
      reminder_time: user.reminder_time,
      timezone: user.timezone || null
    });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao guardar o lembrete.' });
  }
});

// ============================================
// DESENHO DO PERFIL (migração 029; moedas e perfil, PR A, 22/12)
// PUT /api/users/me/avatar   Body: { avatar: "gato" } ou { avatar: null }
// Só uma das 8 chaves de lib/avatars.js, ou null/"" (sem desenho). URL,
// número, chave desconhecida ou corpo sem «avatar»: 400 e nada muda.
// A pessoa é sempre a do token. Sem a 029: 503 calmo.
// Não usa nem devolve avatar_url.
// ============================================
const AVATAR_INVALID_MESSAGE = 'Escolha um dos desenhos da lista.';
const AVATAR_SAVE_ERROR = 'Não deu para salvar. O desenho anterior continua.';

router.put('/me/avatar', auth, async (req, res) => {
  const parsed = parseAvatarBody(req.body);
  if (!parsed.ok) return res.status(400).json({ error: AVATAR_INVALID_MESSAGE, code: 'invalid_avatar' });
  if (await denySuspended(req, res)) return;
  try {
    const r = await db.query(
      `UPDATE users SET avatar_key = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING avatar_key`,
      [parsed.avatar, req.user.userId]
    );
    if (!r.rows[0]) return res.status(401).json({ error: 'Sessão encerrada. Entre de novo.', code: 'session_ended' });
    res.json({ avatar: cleanAvatar(r.rows[0].avatar_key) });
  } catch (err) {
    if (err && err.code === '42703') return res.status(503).json({ error: AVATAR_SAVE_ERROR, code: 'avatar_unavailable' });
    if (err && err.code === '23514') return res.status(400).json({ error: AVATAR_INVALID_MESSAGE, code: 'invalid_avatar' });
    res.status(500).json({ error: AVATAR_SAVE_ERROR });
  }
});

// ============================================
// PAUSA DOS AVISOS POR 24 H (N1 PR 2, 21/12)
// POST   /api/users/me/reminders/pause   -> pausa todos os avisos por 24 h
//        (GREATEST: nunca encurta uma pausa maior já gravada)
// DELETE /api/users/me/reminders/pause   -> retoma
// Só a própria pessoa (o id vem do token, nunca do corpo).
// A coluna vem da migração 027: sem ela, 503 calmo.
// ============================================
router.post('/me/reminders/pause', auth, async (req, res) => {
  const userId = req.user.userId;
  try {
    const r = await db.query(
      `UPDATE users SET reminders_paused_until = GREATEST(coalesce(reminders_paused_until, NOW()), NOW() + make_interval(hours => $2))
       WHERE id = $1
       RETURNING reminders_paused_until`,
      [userId, PAUSA_HORAS]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Utilizador nao encontrado.' });
    res.json({ paused: true, paused_until: r.rows[0].reminders_paused_until });
  } catch (err) {
    if (err && err.code === '42703') return res.status(503).json({ error: PAUSA_UNAVAILABLE_MESSAGE, code: 'pause_unavailable' });
    res.status(500).json({ error: 'Erro ao pausar os avisos.' });
  }
});

router.delete('/me/reminders/pause', auth, async (req, res) => {
  const userId = req.user.userId;
  try {
    const r = await db.query(
      `UPDATE users SET reminders_paused_until = NULL
       WHERE id = $1
       RETURNING reminders_paused_until`,
      [userId]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Utilizador nao encontrado.' });
    res.json({ paused: false, paused_until: null });
  } catch (err) {
    if (err && err.code === '42703') return res.status(503).json({ error: PAUSA_UNAVAILABLE_MESSAGE, code: 'pause_unavailable' });
    res.status(500).json({ error: 'Erro ao retomar os avisos.' });
  }
});

// ============================================
// ACEITAR DE NOVO OS TERMOS E A PRIVACIDADE
// POST /api/users/me/legal-acceptance
// Body: { terms_version, privacy_version } (as versões que a tela mostrou)
//
// Para contas sem registro de aceite ou quando a versão atual mudou
// (user.legal.needs_acceptance no /me e no login). Só a versão atual vale;
// versão antiga ou vazia: 400 e nada muda. Grava a hora do servidor.
// A pessoa é sempre a do token. Antes da migração 008: 503 calmo.
// ============================================
router.post('/me/legal-acceptance', auth, async (req, res) => {
  const acceptance = checkAcceptance(req.body, { reaccept: true });
  if (!acceptance.ok) {
    return res.status(acceptance.status).json(legalErrorBody(acceptance));
  }
  try {
    const result = await db.query(
      `UPDATE users
       SET terms_version = $2, terms_accepted_at = NOW(),
           privacy_version = $3, privacy_accepted_at = NOW(),
           updated_at = NOW()
       WHERE id = $1
       RETURNING terms_version, terms_accepted_at, privacy_version, privacy_accepted_at`,
      [req.user.userId, acceptance.terms, acceptance.privacy]
    );
    if (!result.rows[0]) {
      return res.status(404).json({ error: 'Utilizador nao encontrado.' });
    }
    return res.json({ legal: legalStatus(result.rows[0]) });
  } catch (err) {
    if (err && err.code === '42703') {
      return res.status(503).json({ error: LEGAL_SAVE_ERROR_MESSAGE, code: 'legal_unavailable' });
    }
    return res.status(500).json({ error: LEGAL_SAVE_ERROR_MESSAGE });
  }
});

// ============================================
// LEMBRETES E NOVIDADES (lib/notification-preferences.js)
// GET /api/users/me/notification-preferences
// PUT /api/users/me/notification-preferences
//     Body: { reminders?: true|false, news?: true|false, messages?: true|false } (ao menos um)
// Resposta: { reminders: { choice, decided_at }, news: {...}, messages: {...} }
// messages = aviso de mensagem nova do chat (migração 010). Antes da 010:
// GET responde null; PUT com messages responde 503.
// choice: "yes" | "no" | null (null = ainda não escolheu: não envia).
// Cada escolha muda sozinha, com a hora do servidor e a versão do texto.
// Antes da migração 009: GET responde null nas duas; PUT responde 503.
// ============================================
router.get('/me/notification-preferences', auth, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT ${PREFS_SELECT} FROM users WHERE id = $1`,
      [req.user.userId]
    );
    if (!result.rows[0]) {
      return res.status(404).json({ error: 'Utilizador nao encontrado.' });
    }
    return res.json(prefsPayload(result.rows[0]));
  } catch (err) {
    return res.status(500).json({ error: PREFS_LOAD_ERROR });
  }
});

router.put('/me/notification-preferences', auth, async (req, res) => {
  const changes = parsePrefsBody(req.body);
  if (!changes) {
    return res.status(400).json({ error: PREFS_BODY_ERROR, code: 'preferences_invalid' });
  }
  // Nomes de coluna só da lista fixa (KINDS); valores sempre por parâmetro.
  const sets = [];
  const params = [req.user.userId, NOTIFICATION_CHOICE_VERSION];
  for (const [key, value] of Object.entries(changes)) {
    const column = NOTIFICATION_KINDS[key];
    params.push(value);
    sets.push(`${column} = $${params.length}, ${column}_at = NOW(), ${column}_version = $2`);
  }
  try {
    const result = await db.query(
      `UPDATE users
       SET ${sets.join(', ')}
       WHERE id = $1
       RETURNING ${PREFS_SELECT}`,
      params
    );
    if (!result.rows[0]) {
      return res.status(404).json({ error: 'Utilizador nao encontrado.' });
    }
    return res.json(prefsPayload(result.rows[0]));
  } catch (err) {
    if (err && err.code === '42703') {
      return res.status(503).json({ error: PREFS_SAVE_ERROR, code: 'preferences_unavailable' });
    }
    return res.status(500).json({ error: PREFS_SAVE_ERROR });
  }
});

// ============================================
// CONSENTIMENTO PARA GUARDAR A NOTA DO CHECK-IN (lib/note-consent.js)
// GET    /api/users/me/note-consent  → a escolha atual
// POST   /api/users/me/note-consent  → dar o consentimento
//        Body: { consent: true } (ação afirmativa; nada mais vale como sim)
// DELETE /api/users/me/note-consent  → «Não guardar» ou retirar: grava
//        "não" com a hora do servidor e apaga as notas já guardadas da
//        pessoa (o registro dos dias continua). Vale também para o primeiro
//        «Não guardar», para a pergunta não voltar.
// Resposta: { note_consent: "yes" | "no" | null, decided_at, version }
// (null = ainda não respondeu, vale como "não"). A data vem do servidor.
// Antes da migração 007: GET responde null; POST e DELETE respondem 503
// calmo, sem gravar nada (e o check-in já não guarda nota sem o sim).
// Nada do pedido vai para log.
// ============================================
router.get('/me/note-consent', auth, async (req, res) => {
  try {
    const result = await db.query(consentSelectSql(), [req.user.userId]);
    if (!result.rows[0]) {
      return res.status(404).json({ error: 'Utilizador nao encontrado.' });
    }
    return res.json(consentPayload(result.rows[0]));
  } catch (err) {
    return res.status(500).json({ error: NOTE_CONSENT_LOAD_ERROR });
  }
});

router.post('/me/note-consent', auth, async (req, res) => {
  if (!req.body || req.body.consent !== true) {
    return res.status(400).json({ error: NOTE_CONSENT_BODY_ERROR, code: 'consent_required' });
  }
  try {
    const result = await db.query(
      `UPDATE users
       SET note_consent = TRUE, note_consent_at = NOW(), note_consent_version = $2
       WHERE id = $1
       RETURNING note_consent::text AS choice, note_consent_at AS decided_at,
                 note_consent_version AS version`,
      [req.user.userId, NOTE_CONSENT_VERSION]
    );
    if (!result.rows[0]) {
      return res.status(404).json({ error: 'Utilizador nao encontrado.' });
    }
    return res.json(consentPayload(result.rows[0]));
  } catch (err) {
    if (err && err.code === '42703') {
      return res.status(503).json({ error: NOTE_CONSENT_SAVE_ERROR, code: 'consent_unavailable' });
    }
    return res.status(500).json({ error: NOTE_CONSENT_SAVE_ERROR });
  }
});

router.delete('/me/note-consent', auth, async (req, res) => {
  let client;
  try {
    client = await db.connect();
    await client.query('BEGIN');
    // O UPDATE trava a linha da pessoa. O check-in trava a mesma linha
    // (FOR SHARE) antes de ler a escolha: ou ele termina antes (e a nota
    // dele é apagada abaixo), ou espera e já lê o "não".
    const result = await client.query(
      `UPDATE users
       SET note_consent = FALSE, note_consent_at = NOW(), note_consent_version = $2
       WHERE id = $1
       RETURNING note_consent::text AS choice, note_consent_at AS decided_at,
                 note_consent_version AS version`,
      [req.user.userId, NOTE_CONSENT_VERSION]
    );
    if (!result.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Utilizador nao encontrado.' });
    }
    // Só as notas DESTA pessoa (as do parceiro no Duo ficam).
    const cleared = await client.query(
      `UPDATE checkins SET note = NULL
       WHERE user_id = $1 AND note IS NOT NULL`,
      [req.user.userId]
    );
    // A memória do assistente (migração 019) guarda trechos das notas: sai
    // junto (auditoria do Argos, item 6). Antes da 019 a tabela não existe:
    // SAVEPOINT, e só esse passo é desfeito.
    await client.query('SAVEPOINT memoria_assistente');
    try {
      await client.query('DELETE FROM assistant_contexts WHERE user_id = $1', [req.user.userId]);
      await client.query('RELEASE SAVEPOINT memoria_assistente');
    } catch (err) {
      if (!err || err.code !== '42P01') throw err;
      await client.query('ROLLBACK TO SAVEPOINT memoria_assistente');
    }
    await client.query('COMMIT');
    return res.json({
      ...consentPayload(result.rows[0]),
      notes_deleted: cleared && typeof cleared.rowCount === 'number' ? cleared.rowCount : 0
    });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    }
    if (err && err.code === '42703') {
      return res.status(503).json({ error: NOTE_CONSENT_SAVE_ERROR, code: 'consent_unavailable' });
    }
    return res.status(500).json({ error: NOTE_CONSENT_SAVE_ERROR });
  } finally {
    if (client) client.release();
  }
});

// ============================================
// CONSENTIMENTO PARA DADO DE SAÚDE DA MISSÃO DE PARAR (Parte 5, 18/12)
// GET    /api/users/me/health-consent  → { health_consent: "yes" | null, decided_at, version }
// POST   /api/users/me/health-consent  Body: { consent: true }  (só o sim explícito)
// DELETE /api/users/me/health-consent  → retira e apaga o «quando der vontade»
//        (missions.urge_plan) e as marcas «passei do limite» (checkins.relapse)
//        DESTA pessoa. Os dias continuam registrados; a sequência não muda.
// Migração 026. Antes dela: GET responde null; POST e DELETE, 503 calmo.
// O limite por dia e a troca única não dependem deste consentimento.
// Nada do pedido vai para log.
// ============================================
router.get('/me/health-consent', auth, async (req, res) => {
  try {
    const result = await db.query(healthConsentSelectSql(), [req.user.userId]);
    if (!result.rows[0]) return res.status(404).json({ error: 'Utilizador nao encontrado.' });
    return res.json({ ...healthConsentPayload(result.rows[0]), available: result.rows[0].has_column === true });
  } catch (err) {
    return res.status(500).json({ error: HEALTH_CONSENT_LOAD_ERROR });
  }
});

router.post('/me/health-consent', auth, async (req, res) => {
  if (!req.body || req.body.consent !== true) {
    return res.status(400).json({ error: HEALTH_CONSENT_BODY_ERROR, code: 'consent_required' });
  }
  try {
    const result = await db.query(
      `UPDATE users
       SET health_consent_at = NOW(), health_consent_version = $2
       WHERE id = $1
       RETURNING health_consent_at AS decided_at, health_consent_version AS version`,
      [req.user.userId, HEALTH_CONSENT_VERSION]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Utilizador nao encontrado.' });
    return res.json(healthConsentPayload(result.rows[0]));
  } catch (err) {
    if (err && err.code === '42703') {
      return res.status(503).json({ error: HEALTH_CONSENT_UNAVAILABLE, code: 'health_consent_unavailable' });
    }
    return res.status(500).json({ error: HEALTH_CONSENT_SAVE_ERROR });
  }
});

router.delete('/me/health-consent', auth, async (req, res) => {
  let client;
  try {
    client = await db.connect();
    await client.query('BEGIN');
    // O UPDATE trava a linha da pessoa. A criação da missão, a troca e o
    // check-in com recaída leem a escolha com a mesma linha travada: ou
    // terminam antes (e o que gravaram é apagado abaixo), ou esperam e já
    // leem o «não».
    const result = await client.query(
      `UPDATE users
       SET health_consent_at = NULL, health_consent_version = NULL
       WHERE id = $1
       RETURNING health_consent_at AS decided_at, health_consent_version AS version`,
      [req.user.userId]
    );
    if (!result.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Utilizador nao encontrado.' });
    }
    // Só o que é DESTA pessoa: o plano das missões dela e as marcas dos
    // check-ins dela (no Duo, as do parceiro ficam). O dia continua registrado.
    const plans = await client.query(
      `UPDATE missions SET urge_plan = NULL
       WHERE user_id = $1 AND urge_plan IS NOT NULL`,
      [req.user.userId]
    );
    const marks = await client.query(
      `UPDATE checkins SET relapse = FALSE
       WHERE user_id = $1 AND relapse = TRUE`,
      [req.user.userId]
    );
    await client.query('COMMIT');
    const count = (r) => (r && typeof r.rowCount === 'number' ? r.rowCount : 0);
    return res.json({
      ...healthConsentPayload(result.rows[0]),
      plans_deleted: count(plans),
      relapse_marks_deleted: count(marks)
    });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    }
    if (err && err.code === '42703') {
      return res.status(503).json({ error: HEALTH_CONSENT_UNAVAILABLE, code: 'health_consent_unavailable' });
    }
    return res.status(500).json({ error: HEALTH_CONSENT_SAVE_ERROR });
  } finally {
    if (client) client.release();
  }
});

router.put('/profile', auth, async (req, res) => {
  const { username, bio, avatar_url, birth_date } = req.body;
  const userId = req.user.userId;

  try {
    // Contas antigas foram criadas antes da confirmação de idade. Elas
    // confirmam aqui, na rota que já existe: a data serve só para conferir
    // 18+, nunca é guardada nem logada. Quem já confirmou não repete.
    const atual = await db.query(
      `SELECT username, bio, avatar_url,
              (to_jsonb(users) ->> 'adult_confirmed_at') IS NOT NULL AS adult_confirmed
       FROM users WHERE id = $1`,
      [userId]
    );
    const linha = atual.rows[0] || {};

    /* Quem só confirma a idade não precisa reenviar o username: usamos o
       nome que já está no banco, sem deixar o cache do aparelho decidir. */
    const usernameFinal = (typeof username === 'string' && username.trim()) || linha.username;
    if (!usernameFinal) {
      return res.status(400).json({ error: 'Username não pode estar vazio.' });
    }

    // Suspensa não muda o nome (os outros veem). Confirmar a idade continua.
    const trocaNome = usernameFinal !== linha.username;
    if (trocaNome && await denySuspended(req, res, null, { texts: [username] })) return;

    // Verificar se username já está em uso por outro utilizador
    const existing = await db.query(
      'SELECT id FROM users WHERE username = $1 AND id != $2',
      [usernameFinal, userId]
    );
    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'Este username já está em uso.' });
    }

    const safeAvatarUrl = avatar_url?.trim() || null;
    if (safeAvatarUrl && !/^https?:\/\//i.test(safeAvatarUrl)) {
      return res.status(400).json({ error: 'A foto precisa ser um link http ou https.' });
    }

    let adultConfirmed = linha.adult_confirmed === true;

    if (birth_date !== undefined && !adultConfirmed) {
      const adult = checkAdult(birth_date);
      if (!adult.ok) {
        return res.status(adult.status).json({
          error: adult.error,
          ...(adult.under_age ? { under_age: true } : {})
        });
      }
      adultConfirmed = true;
    }

    /* Campo omitido mantém o valor atual: confirmar a idade não apaga
       bio nem foto de quem já tinha perfil preenchido. */
    const bioFinal = bio === undefined ? (linha.bio ?? null) : (bio?.trim() || null);
    const avatarFinal = avatar_url === undefined ? (linha.avatar_url ?? null) : safeAvatarUrl;

    const result = await db.query(
      `UPDATE users SET username = $1, bio = $2, avatar_url = $3,
                        adult_confirmed_at = CASE WHEN $4
                          THEN COALESCE(adult_confirmed_at, NOW())
                          ELSE adult_confirmed_at END,
                        updated_at = NOW()
       WHERE id = $5${trocaNome ? ` AND NOT ${suspendedSql('users')}` : ''}
       RETURNING id, username, email, bio, avatar_url, created_at, updated_at,
                 adult_confirmed_at IS NOT NULL AS adult_confirmed`,
      [usernameFinal, bioFinal, avatarFinal, adultConfirmed, userId]
    );

    const user = result.rows[0];
    // Suspensa no meio do pedido: o próprio UPDATE recusou.
    if (!user && await denySuspended(req, res, db, { texts: [username] })) return;

    // Gerar novo token com username atualizado. Mantém a versão da senha
    // que o auth conferiu neste pedido: troca no meio não deixa sessão viva.
    const token = assinarSessao(user, req.passwordVersion);

    res.json({ user, token, message: 'Perfil atualizado!' });

  } catch (err) {
    res.status(500).json({ error: 'Erro ao atualizar perfil.' });
  }
});

// ============================================
// LISTA DE BLOQUEIOS E DESBLOQUEAR (migração 011, sem migração nova)
// GET    /api/users/me/blocks
// DELETE /api/users/me/blocks/:blockId
//
// A pessoa é sempre a do token. A lista só traz quem EU bloqueei
// (blocker_id = eu), com o username atual, do mais recente ao mais
// antigo, no máximo 100. Não devolve e-mail, bio, avatar, o id interno
// de ninguém, nem se a outra pessoa também me bloqueou.
//
// Desbloquear apaga só a minha linha (id + blocker_id). Se a linha não
// existe ou é de outra pessoa, a resposta é a mesma: 200 { unblocked: true }.
// Não confirma se a linha alheia existe e não a apaga. O outro sentido,
// se houver, continua impedindo um par novo.
//
// Id que não é inteiro positivo até 2147483647: 400, sem consultar o banco.
// Sem a tabela da 011: 503. Outro erro de banco: 500 calmo, log só do código.
//
// Limite em memória (lib/block-list-limit.js), por pessoa: 30 leituras
// por minuto e 10 desbloqueios por hora. Conta todo pedido autenticado,
// antes da validação e do banco, para não furar a cota com id inválido.
// Cache-Control: no-store em toda resposta destas rotas (também nos erros).
// ============================================
const BLOCK_LIST_LIMIT_MESSAGE = 'Você consultou a lista muitas vezes. Espere um minuto e tente de novo.';
const BLOCK_DELETE_LIMIT_MESSAGE = 'Você pediu muitos desbloqueios nesta hora. Tente de novo mais tarde.';
const BLOCK_ID_INVALID_MESSAGE = 'O identificador do bloqueio não é válido.';
const BLOCK_LIST_UNAVAILABLE_MESSAGE = 'A lista de bloqueios ainda não está disponível. Tente de novo mais tarde.';
const BLOCK_DELETE_UNAVAILABLE_MESSAGE = 'O desbloqueio ainda não está disponível. Tente de novo mais tarde.';
const BLOCK_LIST_ERROR_MESSAGE = 'Não deu para carregar a lista agora. Tente de novo daqui a pouco.';
const BLOCK_DELETE_ERROR_MESSAGE = 'Não deu para desbloquear agora. Tente de novo daqui a pouco.';

function isMissingBlocksSchema(err) {
  return !!(err && (err.code === '42703' || err.code === '42P01'));
}

function noStore(res) {
  res.set('Cache-Control', 'no-store');
  return res;
}

function tooManyBlocks(res, seconds, error) {
  res.set('Retry-After', String(seconds));
  return noStore(res).status(429).json({ error, code: 'too_many_requests' });
}

// Inteiro positivo que cabe num INTEGER do Postgres, sem zero à esquerda.
function parseBlockId(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/.test(value)) return null;
  const id = Number(value);
  return Number.isInteger(id) && id <= 2147483647 ? id : null;
}

router.get('/me/blocks', auth, async (req, res) => {
  const userId = Number(req.user.userId);
  const slot = consumeBlockListRead(userId);
  if (!slot.ok) return tooManyBlocks(res, slot.retryAfter, BLOCK_LIST_LIMIT_MESSAGE);

  try {
    const result = await db.query(
      `SELECT b.id AS block_id, u.username, b.created_at
       FROM user_blocks b
       JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = $1
       ORDER BY b.created_at DESC, b.id DESC
       LIMIT 100`,
      [userId]
    );
    // Lista fechada: coluna a mais que a consulta trouxesse não sai.
    const blocks = result.rows.map((row) => ({
      block_id: row.block_id,
      username: row.username,
      created_at: row.created_at
    }));
    return noStore(res).json({ blocks });
  } catch (err) {
    if (isMissingBlocksSchema(err)) {
      return noStore(res).status(503).json({ error: BLOCK_LIST_UNAVAILABLE_MESSAGE });
    }
    console.error('Block list error:', (err && (err.code || err.name)) || 'unknown');
    return noStore(res).status(500).json({ error: BLOCK_LIST_ERROR_MESSAGE });
  }
});

router.delete('/me/blocks/:blockId', auth, async (req, res) => {
  const userId = Number(req.user.userId);
  const slot = consumeBlockListDelete(userId);
  if (!slot.ok) return tooManyBlocks(res, slot.retryAfter, BLOCK_DELETE_LIMIT_MESSAGE);

  const blockId = parseBlockId(req.params.blockId);
  if (!blockId) {
    return noStore(res).status(400).json({ error: BLOCK_ID_INVALID_MESSAGE });
  }

  try {
    // As duas condições juntas: id válido de outra pessoa não apaga nada.
    await db.query(
      `DELETE FROM user_blocks
       WHERE id = $1 AND blocker_id = $2`,
      [blockId, userId]
    );
    return noStore(res).json({ unblocked: true });
  } catch (err) {
    if (isMissingBlocksSchema(err)) {
      return noStore(res).status(503).json({ error: BLOCK_DELETE_UNAVAILABLE_MESSAGE });
    }
    console.error('Block delete error:', (err && (err.code || err.name)) || 'unknown');
    return noStore(res).status(500).json({ error: BLOCK_DELETE_ERROR_MESSAGE });
  }
});

// ============================================
// EXCLUIR A CONTA
// DELETE /api/users/me
// Body: { password }
//
// Pede a senha atual (spec da Clara: «Digite sua senha para confirmar»).
// Senha errada: 403 com code "wrong_password" e nada apagado. Apaga tudo
// numa transação (lib/account-deletion.js). Depois, o middleware de login
// recusa o token (a conta não existe mais). Sem prazo de arrependimento:
// apaga na hora (decisão de 22/11). Nada do pedido vai para log.
// A conta de admin não se exclui por aqui (403). Senhas erradas demais:
// 429 por 15 minutos (lib/password-attempts.js).
// ============================================
const ACCOUNT_DELETE_PASSWORD_MESSAGE = 'Digite sua senha para confirmar.';
const ACCOUNT_DELETE_WRONG_PASSWORD_MESSAGE = 'Senha incorreta. Sua conta não foi excluída.';
const ACCOUNT_DELETE_FAILED_MESSAGE = 'Não foi possível excluir agora. Tente de novo.';
const ACCOUNT_DELETE_BUSY_MESSAGE = 'Não foi possível excluir agora. Nada foi apagado. Espere alguns segundos e tente de novo.';
// Exclusões ao mesmo tempo neste servidor. Cada uma segura uma conexão enquanto
// espera a vez; com este teto, o Pool (padrão 5) sempre sobra para o resto.
const ACCOUNT_DELETE_MAX_OPEN = 3;
let openDeletions = 0;
const ACCOUNT_DELETE_ADMIN_MESSAGE = 'A conta de administração não pode ser excluída por aqui.';
const ACCOUNT_DELETE_TOO_MANY_MESSAGE = 'Muitas tentativas com a senha errada. Sua conta não foi excluída. Tente de novo em 15 minutos.';

function deletionBusy(res) {
  res.set('Retry-After', '5');
  return res.status(503).json({ error: ACCOUNT_DELETE_BUSY_MESSAGE, code: 'deletion_busy' });
}

function tooMany(res, seconds) {
  res.set('Retry-After', String(seconds));
  return res.status(429).json({ error: ACCOUNT_DELETE_TOO_MANY_MESSAGE, code: 'too_many_attempts' });
}

router.delete('/me', auth, async (req, res) => {
  const userId = Number(req.user.userId);
  const password = req.body?.password;

  if (isAdmin(req.user)) {
    return res.status(403).json({ error: ACCOUNT_DELETE_ADMIN_MESSAGE, code: 'admin_account' });
  }

  const lockedBefore = lockedForSeconds(userId);
  if (lockedBefore) return tooMany(res, lockedBefore);

  if (typeof password !== 'string' || password.length === 0 || password.length > 200) {
    return res.status(400).json({ error: ACCOUNT_DELETE_PASSWORD_MESSAGE, code: 'password_required' });
  }

  if (openDeletions >= ACCOUNT_DELETE_MAX_OPEN) return deletionBusy(res);
  openDeletions += 1;
  let client;
  try {
    client = await db.connect();
    await client.query('BEGIN');
    await client.query(ACCOUNT_DELETION_TIMEOUT_SQL);
    await client.query(ACCOUNT_DELETION_LOCK_SQL);
    // Trava a linha da pessoa: um check-in, post ou mensagem ao mesmo tempo
    // espera e depois falha pela chave estrangeira, sem deixar resto.
    const userRes = await client.query(
      'SELECT id, password FROM users WHERE id = $1 FOR UPDATE',
      [userId]
    );
    const user = userRes.rows[0];
    // De novo com a linha travada: pedidos ao mesmo tempo esperam aqui um
    // pelo outro e veem a contagem do anterior.
    const lockedNow = lockedForSeconds(userId);
    if (lockedNow) {
      await client.query('ROLLBACK');
      return tooMany(res, lockedNow);
    }
    const valid = user ? await bcrypt.compare(password, user.password) : false;
    if (!valid) {
      const lockedAfter = recordWrong(userId);
      await client.query('ROLLBACK');
      if (lockedAfter) return tooMany(res, lockedAfter);
      return res.status(403).json({ error: ACCOUNT_DELETE_WRONG_PASSWORD_MESSAGE, code: 'wrong_password' });
    }

    // Antes de apagar: depois não há mais e-mail nem aceite. Nunca impede.
    await saveAcceptanceProof(client, userId);
    await deleteAccountData(client, userId);
    await client.query('COMMIT');
    clearAttempts(userId);
    return res.json({ deleted: true });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* nada a desfazer */ }
    }
    if (err && err.code === '55P03') return deletionBusy(res);
    // Só o tipo do erro: nada do pedido nem dos dados.
    console.error('Account deletion error:', (err && (err.code || err.name)) || 'unknown');
    return res.status(500).json({ error: ACCOUNT_DELETE_FAILED_MESSAGE });
  } finally {
    openDeletions -= 1;
    if (client) client.release();
  }
});

module.exports = router;
