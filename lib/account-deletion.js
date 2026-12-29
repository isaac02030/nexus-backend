// ============================================
// NEXUS — Excluir a conta (dados da pessoa)
//
// Base: legal/privacidade-beta-2.md, seção 9 (privado do conselho). Apaga
// conta, e-mail, senha, confirmação 18+, lembrete, contratos e missões,
// check-ins e notas, mensagens, contato da Porta Aberta, inscrições de push,
// registro de avisos, posts e denúncias feitas pela pessoa, e (migração 011)
// bloqueios e denúncias do chat. Saem também (migração 018) os comentários
// escritos pela pessoa ou feitos nos posts dela, com denúncias e apoios, e
// (migração 023) as notas da dupla e os aceites do Grande Irmão do Duo.
//
// Tudo numa transação só (o chamador abre e fecha). Os comandos são
// explícitos, sem depender só do ON DELETE CASCADE, para nada ficar órfão
// e para a lista ser lida e testada num lugar só.
//
// Regras (decisão de 22/11, excluir conta):
// - Missão de que a pessoa é DONA, com parceiro (Duo na mesma missão):
//   passa ao parceiro, que fica com os check-ins, notas e mensagens dele.
//   Os textos do contrato de quem saiu viram NULL e o título vira um texto
//   neutro fixo. A missão vira solo. started_at NÃO muda: os dias de todos
//   os check-ins já gravados foram contados a partir dele (lib/mission-days).
// - Missão que a pessoa ESCREVEU e já tinha passado ao parceiro (saiu do Duo
//   antes de excluir a conta): fica com quem a continua, sem os textos do
//   contrato de quem saiu e com o mesmo título neutro. Ver escritaPorQuemSaiu.
// - Missão de que a pessoa é dona, sem parceiro, ou cujo parceiro veio de um
//   par por mission_matches (o outro tem a missão dele): sai inteira. Um par
//   antigo, já encerrado, não conta contra o Duo que veio depois.
// - Missão do OUTRO em que a pessoa era parceira: fica para o dono, como
//   no fim de um par (routes/missions.js, endLinkedMissionMatch): vira solo,
//   sem parceiro, e o contato da Porta Aberta de quem saiu é apagado.
// - Par por mission_matches ativo com uma missão da pessoa: a missão do
//   outro lado também vira solo, sem parceiro (como endLinkedMissionMatch).
// - Denúncias recebidas nos posts da pessoa saem com os posts.
// - Comunidade e missão de comunidade criadas pela pessoa ficam para os
//   outros membros, sem autor (created_by NULL).
// Nenhum texto da pessoa é registrado em log.

// Título da missão que passa ao parceiro (texto para o sim do dono do
// projeto). Constante fixa: entra no SQL como literal, sem dado de ninguém.
const TRANSFERRED_MISSION_TITLE = 'Missão sem título';

if (/'/.test(TRANSFERRED_MISSION_TITLE)) {
  throw new Error('TRANSFERRED_MISSION_TITLE não pode ter aspas simples.');
}

// Campos de parceiro zerados (mesmo molde de endLinkedMissionMatch).
const CLEAR_PARTNER = `partner_id = NULL,
              partner_contact = NULL,
              partner_score = 0,
              partner_started_at = NULL,
              pair_started_at = NULL,
              match_preference = NULL,
              mode = 'solo'`;

// O parceiro está nesta MESMA missão (Duo), e não numa missão própria ligada
// por mission_matches. Impede: par ativo; ou par encerrado de que o parceiro
// ainda é resto (dado antigo): a missão do outro lado é dele e nada mostra que
// este par começou depois daquele fim. Quem entrou por convite depois do fim
// recebe a missão, mesmo sendo a mesma pessoa de antes: partner_id e
// pair_started_at são limpos quando um par acaba e regravados no aceite.
function semParQueImpede(m) {
  return `NOT EXISTS (
              SELECT 1 FROM mission_matches mm
              WHERE (mm.mission_a_id = ${m}.id OR mm.mission_b_id = ${m}.id)
                AND (mm.status = 'active'
                  OR ((${m}.pair_started_at > mm.ended_at) IS NOT TRUE
                    AND EXISTS (
                      SELECT 1 FROM missions outra
                      WHERE outra.id IN (mm.mission_a_id, mm.mission_b_id)
                        AND outra.id <> ${m}.id
                        AND outra.user_id = ${m}.partner_id
                    )))
            )`;
}

// A missão m foi escrita por $1 e hoje é de outra pessoa. Quem prova é o
// convite de Duo usado (mission_invites): só o dono convida, e o primeiro a
// convidar é quem criou a missão. Título, porquê, plano se falhar, estudo e
// assunto só se escrevem ao criar: não há rota que os mude depois, logo são
// sempre dele. ROTA NOVA QUE EDITE ESSES CAMPOS: rever esta regra (o teste
// «só a criação escreve o contrato» falha para lembrar).
function escritaPorQuemSaiu(m) {
  return `${m}.user_id <> $1
            AND EXISTS (
              SELECT 1 FROM mission_invites i
              WHERE i.mission_id = ${m}.id AND i.kind = 'duo'
                AND i.used_at IS NOT NULL AND i.created_by = $1
                AND NOT EXISTS (
                  SELECT 1 FROM mission_invites antes
                  WHERE antes.mission_id = ${m}.id AND antes.kind = 'duo'
                    AND antes.used_at < i.used_at AND antes.created_by <> $1
                )
            )`;
}

// O mínimo é o único que muda depois, uma vez só, na troca para «de parar»
// (direction_switched_at), e só pelo dono daquela hora. É de $1 quando não
// houve troca; quando ela foi antes do primeiro convite usado; quando o último
// convite usado ANTES da troca era de $1 e o aviso dela foi para quem o usou
// (o Duo daquela hora era $1 com essa pessoa); ou quando $1, que nunca foi
// parceiro aqui, ainda registrou um dia depois dela. Um convite antigo de $1 à
// mesma pessoa não prova nada: a missão pode ter mudado de mãos no meio. Sem
// prova, o texto pode ser do dono de hoje: não se apaga.
const TROCA = "(to_jsonb(missions) ->> 'direction_switched_at')::timestamptz";
const MINIMO_DE_QUEM_SAIU = `(
              ${TROCA} IS NULL
              OR ${TROCA} <= (
                SELECT MIN(i.used_at) FROM mission_invites i
                WHERE i.mission_id = missions.id AND i.kind = 'duo'
              )
              OR EXISTS (
                SELECT 1 FROM notification_log n
                JOIN mission_invites i ON i.mission_id = n.mission_id AND i.used_by = n.user_id
                WHERE n.mission_id = missions.id AND n.kind = 'direction_switch'
                  AND i.kind = 'duo' AND i.created_by = $1 AND i.used_at <= ${TROCA}
                  AND NOT EXISTS (
                    SELECT 1 FROM mission_invites depois
                    WHERE depois.mission_id = missions.id AND depois.kind = 'duo'
                      AND depois.used_at > i.used_at AND depois.used_at <= ${TROCA}
                  )
              )
              OR (EXISTS (
                SELECT 1 FROM checkins c
                WHERE c.mission_id = missions.id AND c.user_id = $1 AND c.created_at > ${TROCA}
              ) AND NOT EXISTS (
                SELECT 1 FROM mission_invites i
                WHERE i.mission_id = missions.id AND i.kind = 'duo' AND i.used_by = $1
              ))
            )`;
// ============================================

// Cada passo recebe só o id da pessoa ($1). A ordem importa: primeiro o que
// aponta para as missões e posts da pessoa, depois as próprias linhas.
const ACCOUNT_DELETION_STEPS = [
  {
    // Migração 023 (Grande Irmão do Duo, 07/12): quem apaga a conta encerra
    // o par, e as notas da dupla somem para os dois (as da pessoa e as do
    // parceiro naquela missão), com os aceites. Vem antes de tudo: precisa
    // achar a missão pelo user_id/partner_id antes da troca de dono. Também
    // as notas e aceites da própria pessoa em qualquer missão. Antes da 023
    // as tabelas não existem (optional).
    name: 'notas_da_dupla',
    optional: true,
    sql: `DELETE FROM duo_assistant_notes
          WHERE author_id = $1
             OR mission_id IN (SELECT id FROM missions WHERE user_id = $1 OR partner_id = $1)`
  },
  {
    name: 'aceites_do_grande_irmao_da_dupla',
    optional: true,
    sql: `DELETE FROM duo_assistant_consents
          WHERE user_id = $1
             OR mission_id IN (SELECT id FROM missions WHERE user_id = $1 OR partner_id = $1)`
  },
  {
    // Migração 013: o assunto da missão é texto livre de quem saiu. Na missão
    // que vai passar ao parceiro (mesma condição do passo seguinte), ele vira
    // NULL ANTES da troca de dono, enquanto ainda dá para achar a missão pelo
    // user_id. A área fica: é só a classificação da missão que o parceiro
    // continua. Antes da 013 a coluna não existe (optional, 42703).
    name: 'assunto_das_missoes_passadas',
    optional: true,
    missingCodes: ['42703'],
    sql: `UPDATE missions
          SET subject = NULL
          WHERE user_id = $1
            AND partner_id IS NOT NULL
            AND partner_id <> $1
            AND ${semParQueImpede('missions')}`
  },
  {
    // Migração 021: o contexto escrito por quem saiu também não passa ao
    // parceiro. Mesma condição da troca de dono; antes da 021, no-op.
    name: 'contexto_das_missoes_passadas',
    optional: true,
    missingCodes: ['42703'],
    sql: `UPDATE missions
          SET context = NULL
          WHERE user_id = $1
            AND partner_id IS NOT NULL
            AND partner_id <> $1
            AND ${semParQueImpede('missions')}`
  },
  {
    // Migração 026 (Parte 5, 18/12): o «quando der vontade, eu faço…» da
    // missão de parar é texto de quem saiu e não passa ao parceiro. A
    // direção fica (é o tipo da missão que o parceiro continua). Mesma
    // condição da troca de dono; antes da 026, no-op.
    name: 'plano_da_vontade_das_missoes_passadas',
    optional: true,
    missingCodes: ['42703'],
    sql: `UPDATE missions
          SET urge_plan = NULL
          WHERE user_id = $1
            AND partner_id IS NOT NULL
            AND partner_id <> $1
            AND ${semParQueImpede('missions')}`
  },
  {
    // O par de duas missões já tinha acabado e o contato que a pessoa deixou na
    // missão do par ainda está lá (dado de antes de o fim do par o apagar). Só
    // o último par daquela missão, que é de quem o contato é. Vem antes da
    // troca de dono e de os pares saírem.
    name: 'contato_deixado_em_par_encerrado',
    sql: `UPDATE missions
          SET partner_contact = NULL
          WHERE partner_contact IS NOT NULL
            AND partner_id IS NULL
            AND user_id <> $1
            AND EXISTS (
              SELECT 1 FROM mission_matches mm
              JOIN missions minha ON minha.id IN (mm.mission_a_id, mm.mission_b_id) AND minha.user_id = $1
              WHERE missions.id IN (mm.mission_a_id, mm.mission_b_id)
                AND NOT EXISTS (
                  SELECT 1 FROM mission_matches depois
                  WHERE missions.id IN (depois.mission_a_id, depois.mission_b_id)
                    AND (depois.started_at, depois.id) > (mm.started_at, mm.id)
                )
            )`
  },
  {
    // Duo, dono sai: a missão passa ao parceiro, sem o contrato de quem saiu.
    // Só o Duo de verdade (o parceiro na MESMA missão; semParQueImpede). No
    // par por mission_matches, routes/missions.js grava partner_id nas duas
    // missões e o outro já tem a dele (achado do Argos no PR 26): essa missão
    // NÃO passa, sai inteira, como solo.
    // É o PRIMEIRO passo: precisa ver os pares antes de eles serem apagados,
    // e os passos seguintes só pegam o que ainda é da pessoa.
    name: 'missoes_passadas_ao_parceiro',
    sql: `UPDATE missions
          SET user_id = partner_id,
              user_score = partner_score,
              user_contact = CASE WHEN mode = 'rival' THEN NULL ELSE partner_contact END,
              title = '${TRANSFERRED_MISSION_TITLE}',
              description = NULL,
              daily_minimum = NULL,
              commitment_window = NULL,
              why_it_matters = NULL,
              fallback_plan = NULL,
              study_focus = NULL,
              study_current_stage = NULL,
              study_target_outcome = NULL,
              ${CLEAR_PARTNER}
          WHERE user_id = $1
            AND partner_id IS NOT NULL
            AND partner_id <> $1
            AND ${semParQueImpede('missions')}`
  },
  {
    // Os três passos seguintes: a pessoa saiu do Duo ANTES de excluir a conta.
    // Vêm depois da troca de dono (quem sair neste mesmo instante cai num dos
    // dois lados) e antes de saírem convites, avisos e check-ins, que são a
    // prova de quem escreveu. Antes da 012 não há convite (optional).
    name: 'minimo_de_quem_ja_tinha_saido',
    optional: true,
    sql: `UPDATE missions
          SET daily_minimum = NULL
          WHERE daily_minimum IS NOT NULL
            AND ${escritaPorQuemSaiu('missions')}
            AND ${MINIMO_DE_QUEM_SAIU}`
  },
  {
    // Migração 013 (coluna) e 012 (convites).
    name: 'assunto_de_quem_ja_tinha_saido',
    optional: true,
    missingCodes: ['42703'],
    sql: `UPDATE missions
          SET subject = NULL
          WHERE subject IS NOT NULL
            AND ${escritaPorQuemSaiu('missions')}`
  },
  {
    // «Quando e onde», plano da vontade e descrição já saíram na saída do Duo
    // (lib/duo-exit.js): os que houver agora são de quem ficou.
    name: 'contrato_de_quem_ja_tinha_saido',
    optional: true,
    sql: `UPDATE missions
          SET title = '${TRANSFERRED_MISSION_TITLE}',
              why_it_matters = NULL,
              fallback_plan = NULL,
              study_focus = NULL,
              study_current_stage = NULL,
              study_target_outcome = NULL
          WHERE ${escritaPorQuemSaiu('missions')}`
  },
  {
    // Só pares ATIVOS: um par antigo, já encerrado, não mexe numa missão do
    // outro que hoje pode estar em outro par.
    name: 'missao_do_outro_lado_do_par',
    sql: `UPDATE missions
          SET user_contact = CASE WHEN mode = 'rival' THEN NULL ELSE user_contact END,
              ${CLEAR_PARTNER}
          WHERE (user_id IS NULL OR user_id <> $1)
            AND id IN (
              SELECT CASE WHEN mm.mission_a_id IN (SELECT id FROM missions WHERE user_id = $1)
                          THEN mm.mission_b_id ELSE mm.mission_a_id END
              FROM mission_matches mm
              WHERE mm.status = 'active'
                AND (mm.mission_a_id IN (SELECT id FROM missions WHERE user_id = $1)
                  OR mm.mission_b_id IN (SELECT id FROM missions WHERE user_id = $1))
            )`
  },
  {
    // O par por mission_matches vai sair e levar a hora em que começou. Se a
    // missão do outro teve um Duo ANTES dele, fica um convite usado sem nome
    // (sem token que sirva) marcando esse começo: é onde acaba o tempo daquele
    // Duo (lib/pair-window.js). Rival por convite já deixa a própria marca.
    name: 'marca_do_par_que_sai',
    optional: true,
    sql: `INSERT INTO mission_invites (mission_id, created_by, kind, token_hash, expires_at, created_at, used_at)
          SELECT o.id, o.user_id, 'rival', md5(random()::text) || md5(random()::text),
                 mm.started_at, mm.started_at, mm.started_at
          FROM mission_matches mm
          JOIN missions mine ON mine.id IN (mm.mission_a_id, mm.mission_b_id) AND mine.user_id = $1
          JOIN missions o ON o.id IN (mm.mission_a_id, mm.mission_b_id) AND o.id <> mine.id AND o.user_id <> $1
          WHERE EXISTS (SELECT 1 FROM mission_invites i WHERE i.mission_id = o.id AND i.used_at < mm.started_at)
            AND NOT EXISTS (SELECT 1 FROM mission_invites i WHERE i.mission_id = o.id AND i.used_at = mm.started_at)`
  },
  {
    // A missão passada ao parceiro não tem par ativo; um par antigo dela, já
    // encerrado, fica com ela. Aqui saem os pares das missões da pessoa.
    name: 'pares_das_missoes',
    sql: `DELETE FROM mission_matches
          WHERE mission_a_id IN (SELECT id FROM missions WHERE user_id = $1)
             OR mission_b_id IN (SELECT id FROM missions WHERE user_id = $1)`
  },
  {
    // Decisão de 01/12 (contexto no fim da missão, item 2): no Duo antigo,
    // quando a parceira sai (aqui, apagando a conta), a descrição (contexto)
    // e o resumo do assistente da missão do outro saem. Só o Duo na MESMA
    // missão: Rival e pares por mission_matches têm cada um a sua missão.
    // Antes da 021 (coluna) ou da 019 (tabela): no-op.
    name: 'contexto_da_missao_do_outro',
    optional: true,
    missingCodes: ['42703'],
    sql: `UPDATE missions
          SET context = NULL
          WHERE partner_id = $1
            AND (user_id IS NULL OR user_id <> $1)
            AND COALESCE(mode, '') <> 'rival'
            AND ${semParQueImpede('missions')}`
  },
  {
    name: 'resumo_da_missao_do_outro',
    optional: true,
    sql: `DELETE FROM assistant_contexts
          WHERE mission_id IN (
            SELECT m.id FROM missions m
            WHERE m.partner_id = $1
              AND (m.user_id IS NULL OR m.user_id <> $1)
              AND COALESCE(m.mode, '') <> 'rival'
              AND ${semParQueImpede('m')}
          )`
  },
  {
    name: 'missoes_do_outro_sem_parceiro',
    sql: `UPDATE missions
          SET user_contact = CASE WHEN mode = 'rival' THEN NULL ELSE user_contact END,
              ${CLEAR_PARTNER}
          WHERE partner_id = $1
            AND (user_id IS NULL OR user_id <> $1)`
  },
  {
    name: 'fusoes_apontando_para_as_missoes',
    sql: `UPDATE missions
          SET merged_into_id = NULL
          WHERE merged_into_id IN (SELECT id FROM missions WHERE user_id = $1)`
  },
  {
    name: 'checkins',
    sql: `DELETE FROM checkins
          WHERE user_id = $1
             OR mission_id IN (SELECT id FROM missions WHERE user_id = $1)`
  },
  {
    // Migração 019: memória do assistente. Antes da 019 a tabela não existe
    // (optional). Vai junto com as missões e com a conta.
    name: 'memoria_do_assistente',
    optional: true,
    sql: `DELETE FROM assistant_contexts
          WHERE user_id = $1
             OR mission_id IN (SELECT id FROM missions WHERE user_id = $1)`
  },
  {
    // Migração 011 (chat): denúncias feitas pela pessoa e as feitas sobre as
    // mensagens que vão sair (as dela e as das missões dela). Antes da 011 a
    // tabela não existe e o passo é pulado (optional).
    name: 'denuncias_de_mensagens',
    optional: true,
    sql: `DELETE FROM message_reports
          WHERE reporter_id = $1
             OR message_id IN (
               SELECT id FROM messages
               WHERE sender_id = $1
                  OR mission_id IN (SELECT id FROM missions WHERE user_id = $1)
             )`
  },
  {
    // Quem usou o convite sai dele; o convite em si só fica quando ainda é a
    // prova de quem escreveu uma missão que hoje é de uma terceira pessoa
    // (criou e saiu; a segunda convidou, saiu e agora exclui a conta).
    name: 'convites_que_ainda_dizem_quem_escreveu',
    optional: true,
    sql: `UPDATE mission_invites
          SET used_by = NULL
          WHERE used_by = $1
            AND created_by <> $1
            AND kind = 'duo'
            AND EXISTS (
              SELECT 1 FROM missions m
              WHERE m.id = mission_invites.mission_id
                AND m.user_id <> $1
                AND m.user_id <> mission_invites.created_by
            )`
  },
  {
    // Convite de OUTRA pessoa que esta usou, numa missão que não é dela: sai o
    // nome, fica só o «neste dia começou outro par». Sem essa marca, o par
    // anterior daquela missão poderia denunciar mensagens escritas para quem
    // está saindo (lib/pair-window.js).
    name: 'convites_usados_ficam_sem_nome',
    optional: true,
    sql: `UPDATE mission_invites
          SET used_by = NULL
          WHERE used_by = $1
            AND created_by <> $1
            AND mission_id NOT IN (SELECT id FROM missions WHERE user_id = $1)`
  },
  {
    // Migração 012 (convite por link): convites que a pessoa criou, e
    // os das missões dela. Antes da 012 a tabela não existe (optional).
    name: 'convites_de_missao',
    optional: true,
    sql: `DELETE FROM mission_invites
          WHERE created_by = $1
             OR used_by = $1
             OR mission_id IN (SELECT id FROM missions WHERE user_id = $1)`
  },
  {
    // Migração 011 (chat): bloqueios feitos pela pessoa e contra ela.
    name: 'bloqueios_do_chat',
    optional: true,
    sql: 'DELETE FROM user_blocks WHERE blocker_id = $1 OR blocked_id = $1'
  },
  {
    name: 'mensagens',
    sql: `DELETE FROM messages
          WHERE sender_id = $1
             OR mission_id IN (SELECT id FROM missions WHERE user_id = $1)`
  },
  {
    name: 'registro_de_avisos',
    sql: `DELETE FROM notification_log
          WHERE user_id = $1
             OR mission_id IN (SELECT id FROM missions WHERE user_id = $1)`
  },
  {
    name: 'inscricoes_de_push',
    sql: 'DELETE FROM push_subscriptions WHERE user_id = $1'
  },
  {
    // Travas da Comunidade antes de mexer em denúncias e apoios: denunciar,
    // restaurar e apagar também travam o item primeiro e as denúncias depois.
    // Na ordem contrária, uma esperaria pela outra.
    name: 'trava_dos_posts',
    sql: 'SELECT id FROM community_posts WHERE user_id = $1 ORDER BY id FOR UPDATE'
  },
  {
    name: 'trava_dos_comentarios',
    optional: true,
    sql: `SELECT id FROM community_comments
          WHERE user_id = $1
             OR post_id IN (SELECT id FROM community_posts WHERE user_id = $1)
          ORDER BY id FOR UPDATE`
  },
  {
    // Migração 015: apoios dados pela pessoa e os recebidos nos posts dela.
    // Antes da 015 a tabela não existe (optional).
    name: 'apoios_dados_e_recebidos',
    optional: true,
    sql: `DELETE FROM community_post_supports
          WHERE user_id = $1
             OR post_id IN (SELECT id FROM community_posts WHERE user_id = $1)`
  },
  {
    // Migração 018: apoios dados a comentários e os recebidos nos comentários
    // escritos pela pessoa ou feitos nos posts dela. Antes da 018: optional.
    name: 'comentarios_apoiados_e_feitos',
    optional: true,
    sql: `DELETE FROM community_comment_supports
          WHERE user_id = $1
             OR comment_id IN (
               SELECT id FROM community_comments
               WHERE user_id = $1
                  OR post_id IN (SELECT id FROM community_posts WHERE user_id = $1)
             )`
  },
  {
    // Migração 018: denúncias feitas a comentários e as recebidas nos
    // comentários da pessoa. Antes da 018: optional.
    name: 'comentarios_denunciados_e_feitos',
    optional: true,
    sql: `DELETE FROM community_comment_reports
          WHERE reporter_id = $1
             OR comment_id IN (
               SELECT id FROM community_comments
               WHERE user_id = $1
                  OR post_id IN (SELECT id FROM community_posts WHERE user_id = $1)
             )`
  },
  {
    // Migração 018: comentários escritos pela pessoa e os feitos nos posts
    // dela. Antes da 018: optional. Vem antes dos posts (chave estrangeira).
    name: 'comentarios',
    optional: true,
    sql: `DELETE FROM community_comments
          WHERE user_id = $1
             OR post_id IN (SELECT id FROM community_posts WHERE user_id = $1)`
  },
  {
    name: 'denuncias_feitas_e_recebidas',
    sql: `DELETE FROM community_post_reports
          WHERE reporter_id = $1
             OR post_id IN (SELECT id FROM community_posts WHERE user_id = $1)`
  },
  {
    name: 'posts',
    sql: 'DELETE FROM community_posts WHERE user_id = $1'
  },
  {
    name: 'contagem_de_membros',
    sql: `UPDATE communities
          SET member_count = GREATEST(member_count - 1, 0)
          WHERE id IN (SELECT community_id FROM community_members WHERE user_id = $1)`
  },
  {
    name: 'membro_de_comunidades',
    sql: 'DELETE FROM community_members WHERE user_id = $1'
  },
  {
    // Migração 017: os registros do dia na Maratona. Antes da 017 a tabela
    // não existe (optional).
    name: 'registros_da_maratona',
    optional: true,
    sql: 'DELETE FROM community_marathon_checkins WHERE user_id = $1'
  },
  {
    name: 'participacao_em_missoes_de_comunidade',
    sql: 'DELETE FROM community_mission_participants WHERE user_id = $1'
  },
  {
    name: 'comunidades_criadas_sem_autor',
    sql: 'UPDATE communities SET created_by = NULL WHERE created_by = $1'
  },
  {
    name: 'missoes_de_comunidade_criadas_sem_autor',
    sql: 'UPDATE community_missions SET created_by = NULL WHERE created_by = $1'
  },
  {
    // Migração 035: denúncias que a pessoa fez e as que falam dela. Depois das
    // comunidades e maratonas (denunciar e a equipe travam o item primeiro e as
    // denúncias depois). As feitas a uma comunidade ou maratona criada por ela
    // ficam: o item também fica, sem autor. Antes da 035: optional.
    name: 'denuncias_de_conteudo',
    optional: true,
    sql: 'DELETE FROM content_reports WHERE reporter_id = $1 OR reported_user_id = $1'
  },
  {
    // Migração 036: o que foi decidido sobre a pessoa e o resultado das
    // denúncias dela. Um gatilho em users garante o mesmo; o passo explícito é
    // a regra daqui. Depois dos itens: quem decide trava o item primeiro.
    // Antes da 036: optional.
    name: 'decisoes_sobre_a_conta',
    optional: true,
    sql: 'DELETE FROM moderation_decisions WHERE user_id = $1'
  },
  {
    name: 'resultado_das_denuncias',
    optional: true,
    sql: 'DELETE FROM report_outcomes WHERE reporter_id = $1'
  },
  {
    name: 'missoes',
    sql: 'DELETE FROM missions WHERE user_id = $1'
  },
  {
    // Migração 024 (opiniões, 13/12): as da pessoa saem. A FK tem ON DELETE
    // CASCADE, mas o passo explícito é a regra daqui. Antes da 024 a tabela
    // não existe (optional).
    name: 'opinioes',
    optional: true,
    sql: 'DELETE FROM feedback WHERE user_id = $1'
  },
  {
    // Migração 030 (moedas, 22/12): ganhos e trocas da pessoa. A FK tem ON
    // DELETE CASCADE, mas o passo explícito é a regra daqui. Antes da 030 a
    // tabela não existe (optional). A forma em uso e o cantinho (031) saem
    // com a linha de users.
    name: 'moedas',
    optional: true,
    sql: 'DELETE FROM coin_ledger WHERE user_id = $1'
  },
  {
    name: 'conta',
    sql: 'DELETE FROM users WHERE id = $1'
  }
];

// Passo optional: tabela (ou coluna, com missingCodes ['42703']) de uma
// migração que pode ainda não ter sido aplicada. Roda dentro de um SAVEPOINT;
// se a tabela não existe (42P01) ou a coluna listada não existe, desfaz só
// esse passo e segue. Qualquer outro erro derruba a exclusão inteira, como antes.
async function runStep(client, step, userId) {
  if (!step.optional) return client.query(step.sql, [userId]);
  await client.query('SAVEPOINT passo_opcional');
  try {
    const result = await client.query(step.sql, [userId]);
    await client.query('RELEASE SAVEPOINT passo_opcional');
    return result;
  } catch (err) {
    const missing = ['42P01', ...(step.missingCodes || [])];
    if (err && missing.includes(err.code)) {
      await client.query('ROLLBACK TO SAVEPOINT passo_opcional');
      return { rowCount: 0 };
    }
    throw err;
  }
}

async function deleteAccountData(client, userId) {
  const counts = {};
  for (const step of ACCOUNT_DELETION_STEPS) {
    const result = await runStep(client, step, userId);
    counts[step.name] = result && typeof result.rowCount === 'number' ? result.rowCount : 0;
  }
  return counts;
}

// Uma exclusão de conta por vez. Duas pessoas que dividiram uma missão mexem
// nas mesmas linhas (missões, convites, contas) a partir de lados opostos: sem
// esta trava, excluindo juntas, uma esperaria pela outra até o banco derrubar
// uma delas. É a PRIMEIRA trava da transação, antes da linha da pessoa, e sai
// sozinha no COMMIT ou no ROLLBACK.
// Nenhuma espera por trava, desta ou de linha, passa de 5 s: aí o banco dá
// 55P03, a transação inteira se desfaz e a rota pede para tentar de novo.
// LOCAL: o limite acaba com a transação e não fica na conexão do Pool.
const ACCOUNT_DELETION_TIMEOUT_SQL = "SET LOCAL lock_timeout = '5s'";
const ACCOUNT_DELETION_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtext('nexus:excluir-conta'))";

module.exports = { ACCOUNT_DELETION_LOCK_SQL, ACCOUNT_DELETION_TIMEOUT_SQL, ACCOUNT_DELETION_STEPS, TRANSFERRED_MISSION_TITLE, deleteAccountData };
