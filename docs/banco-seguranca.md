# Segurança do banco

Este guia explica como o servidor conversa com o Postgres e quem pode fazer o quê no banco. Nenhum valor real aparece aqui: senhas e segredos ficam só nas variáveis do provedor.

## 1. Uma conexão só (Pool único)

Todo o servidor usa um Pool só, em `lib/db.js`. Antes, cada rota abria o seu (eram 11, de até 10 conexões cada), e isso podia passar do limite de um plano pequeno.

- `DATABASE_POOL_MAX`: quantas conexões no máximo. Padrão 5, de 1 a 20.
- Ao desligar (o provedor manda SIGTERM ao reiniciar), o servidor para os lembretes, espera os pedidos em curso, fecha o Pool e sai. Se travar, sai depois de 10 segundos.

Teste feito: 60 pedidos ao mesmo tempo abriram 5 conexões no banco.

## 2. TLS obrigatório

A conexão com o banco é cifrada (TLS) por padrão. A variável `DATABASE_SSL` escolhe o modo:

| Modo | O que faz | Quando usar |
|---|---|---|
| `verify-full` (padrão) | cifra e confere o certificado e o nome do servidor | sempre que der |
| `verify-ca` | cifra e confere o certificado, sem o nome | provedor com certificado próprio, em `DATABASE_SSL_CA` |
| `require` | cifra, mas não confere o certificado | só se o provedor não der o certificado (o servidor avisa ao subir) |
| `disable` | sem TLS | só no seu computador, com o banco em `localhost` |

Regras:

- Com `NODE_ENV=production`, o servidor **não sobe** sem TLS (`disable`, `sslmode=disable` ou `ssl=false` na URL).
- `disable` fora de produção só vale com o banco nesta máquina (localhost, 127.0.0.1, ::1 ou socket). Para outro endereço, recusa.
- `sslmode=prefer` e `allow` são recusados: eles podem conectar sem TLS sem avisar.
- Se `DATABASE_SSL` e o `sslmode` da URL pedirem modos diferentes, o servidor recusa.
- `DATABASE_SSL_CA`: o certificado do provedor (texto PEM). Pode ir numa linha só, com `\n` no lugar das quebras.

Conferido no Railway em 28/11: a rede interna (`postgres.railway.internal`) aceita TLS. O servidor conectou com `nexus_app` e `DATABASE_SSL=verify-ca`, usando a CA do provedor em `DATABASE_SSL_CA` (ela pode vir com `\n` no lugar das quebras; `lib/db-config.js` converte antes de conectar). Se outro provedor não aceitar TLS na rede interna, o servidor não sobe em produção e a saída é o endereço público com TLS.

## 3. Segredos distintos

Em produção, o servidor não sobe se `JWT_SECRET` ou `VERTICE_SECRET`:

- faltarem;
- tiverem menos de 32 caracteres, ou repetirem poucos caracteres;
- forem o texto de exemplo do `env.example`;
- forem iguais entre si.

A mensagem diz qual variável corrigir, nunca o valor. Para gerar cada um:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

O `POST /api/vertice/notify-all` usa só o `VERTICE_SECRET`. Se ele faltar ou for igual ao `JWT_SECRET`, a rota fica desligada (503). O `JWT_SECRET` não abre mais essa porta.

## 4. Usuário do app sem poder de dono

O banco tem dois usuários (papéis):

| Usuário | Para quê | Pode |
|---|---|---|
| das migrações (dono) | rodar `migrations/*.sql` | tudo: criar, mudar e apagar tabelas |
| `nexus_app` | o servidor no ar (`DATABASE_URL`) | só ler e gravar linhas: SELECT, INSERT, UPDATE, DELETE (em `acceptance_proofs`, só inserir, apagar e ler `apagar_em`) |

Assim, se alguém achar uma falha no servidor, não consegue apagar tabelas nem mudar a estrutura do banco.

O usuário das migrações precisa poder criar papéis (CREATEROLE). No Railway isso foi conferido em 28/11: o papel `nexus_app` foi criado pelo usuário do provedor. Em outro provedor, conferir antes.

### Passo a passo (banco novo)

1. Com o endereço do usuário das migrações, rode **todas** as migrações que existem em `migrations/`, em ordem: `001` a `015`, depois `017`, `018`, `019`, `020`, `021`, `022`, `023`, `024`, `025`, `026`, `027`, `028`, `029`, `030`, `031`, `032`, `034`, `035`, `036`, `037` e `038` (não existe `016`; a `033` está reservada). O `database.sql` aplica só `001` a `006`: é um começo, não um banco completo. Sem a `008`, cadastro e reaceite fecham com 503; sem a `019`, a IA fica sem a memória de 30 dias.
   - ⚠️ A `038` acrescenta a marca do aviso por e-mail de que há uma decisão sobre a conta (29/12): `moderation_decisions.notified_at`, uma coluna. Vazia = falta avisar; decisões de antes dela, e as que passam de 3 dias sem aviso, ficam com `-infinity` e não geram e-mail. Nenhum valor que já existe muda. Precisa da `036`. Não precisa reaplicar os papéis. **Não foi aplicada**; aplicar exige a tela «Decisões sobre sua conta» (o link do e-mail) e a Política de Privacidade que conta este e-mail no ar, backup antes, ensaio e sim escrito citando o número do PR. Ordem: a `038`, depois o servidor. Servidor novo sem ela: nenhum aviso sai e as medidas funcionam igual. Servidor antigo com ela: nada quebra. **Depois dela, `RESEND_API_KEY` é o que liga o aviso.** Conferência só de leitura: `scripts/sql/038-antes.sql` e `038-depois.sql`. Volta: servidor antigo e coluna mantida; `038-volta-so-ensaio.sql` é só para o ensaio.
   - ⚠️ A `037` acrescenta a prova do aceite dos Termos de quem excluiu a conta (28/12): uma tabela nova e vazia, `acceptance_proofs`, com um gatilho que não deixa o app apagar uma prova no prazo. Ver a seção 5. Nenhuma linha muda. Precisa da `008`. Depois de aplicar, reaplicar `scripts/sql/papel-do-app.sql` (tira do app o que ele não precisa) e `papel-do-backup.sql`. **Não foi aplicada**; aplicar exige a Política de Privacidade corrigida no ar, backup antes, ensaio e sim escrito citando o número do PR. Ordem: a chave `ACCEPTANCE_PROOF_KEY` no provedor, a `037`, os papéis, depois o servidor. Servidor novo sem ela, ou sem a chave: a conta é apagada do mesmo jeito, sem guardar a prova. **Servidor antigo com ela: nada quebra e a tabela fica vazia.** Conferência só de leitura: `scripts/sql/037-antes.sql` e `037-depois.sql`. Volta: servidor antigo e tabela mantida; `037-volta-so-ensaio.sql` é só para o ensaio.
   - ⚠️ A `036` acrescenta o motivo das decisões da equipe e o resultado das denúncias (28/12): duas tabelas novas e vazias, `moderation_decisions` (medida, tipo, número e data do item, regra de 1 a 4, se veio de denúncia, se foi automático, quando e se foi desfeito; **nunca o texto, um nome ou quem denunciou**) e `report_outcomes` (para quem denunciou: só «removed» ou «kept»; denúncia de pessoa: sempre «reviewed», com ou sem suspensão), mais um gatilho em `users` que apaga as duas junto com a conta. Nenhuma linha muda. Usa as denúncias da `011`, da `018` e da `035`. Depois de aplicar, reaplicar `scripts/sql/papel-do-app.sql` e `papel-do-backup.sql`. **Não foi aplicada**; aplicar exige backup antes, ensaio e sim escrito citando o número do PR. Ordem: a `036`, depois o servidor. Servidor novo sem ela: esconder sozinho por denúncias continua, sem registrar; esconder, apagar e suspender pela equipe respondem 503 e não mudam nada; restaurar, ignorar e reverter continuam. **Servidor antigo com ela: nada quebra, ele age sem registrar o motivo**, e excluir a conta limpa as tabelas do mesmo jeito. Conferência só de leitura: `scripts/sql/036-antes.sql` e `036-depois.sql`. Volta: servidor antigo e tabelas mantidas; `036-volta-so-ensaio.sql` é só para o ensaio. **Limite conhecido:** se quem publicou bloqueou quem denunciou, o «kept» não é gravado, mas quem tem uma segunda conta, não bloqueada, ainda pode abrir o item por ela e confirmar o bloqueio. Já era assim antes destas tabelas.
   - A `035` acrescenta as denúncias de maratona, comunidade e pessoa (28/12): uma tabela nova e vazia, `content_reports` (1 por pessoa por item; sai com a conta; a de pessoa guarda de onde ela foi vista, sem copiar o texto), e `hidden_at` e `restored_at` vazias em `communities` e `community_missions` (NULL = visível, nunca restaurada). Nenhuma linha muda. Não depende da `033` nem da `034`. Depois de aplicar, reaplicar `scripts/sql/papel-do-app.sql` (o `nexus_app` precisa usar a tabela nova). **Não foi aplicada**; aplicar exige backup antes, ensaio e sim escrito citando o número do PR. Ordem: a `035`, depois o servidor. Se o servidor subir antes, nada quebra: nada fica escondido e denunciar esses itens responde 503. O SQL de volta está no começo do arquivo; um servidor antigo volta a mostrar o que estava escondido.
   - A `034` acrescenta a suspensão de conta (28/12): `users.suspended_at`, uma coluna vazia (quando a equipe suspendeu; NULL = não suspensa). Nenhuma linha muda. Não depende da `033`. Depois de aplicar, reaplicar `scripts/sql/papel-do-app.sql`. **Não foi aplicada**; aplicar exige backup antes, ensaio e sim escrito citando o número do PR. Ordem: a `034`, depois o servidor. Se o servidor subir antes, nada quebra: ninguém fica suspenso e as rotas da equipe respondem 503. O SQL de volta está no começo do arquivo.
   - A `032` acrescenta a troca dos dias da missão (27/12): `missions.weekday_history`, uma coluna vazia (as trocas dos dias da semana; NULL = nunca trocou). Nenhuma linha muda. Depois de aplicar, reaplicar `scripts/sql/papel-do-app.sql`. **Não foi aplicada**; aplicar exige backup antes, ensaio e sim escrito citando o número do PR. Ordem: a `032`, depois o servidor que lê o histórico, e só depois a rota que grava. **Depois da primeira troca gravada, não apague a coluna nem volte a um servidor que não a lê**: os dias depois da troca seriam recontados com os dias antigos. Para parar, desligue só a rota.
   - A `031` acrescenta o cantinho do urso (23/12): `users.cantinho_items`, uma coluna vazia (o que está no cantinho; até 8 no banco, e o limite por lugar é do servidor), e três regras (CHECK) que passam a aceitar também `item:<nome>` em `coin_ledger` e a forma `costura`. Nenhuma linha muda. Precisa da `030`. Depois de aplicar, reaplicar `scripts/sql/papel-do-app.sql`. **Não foi aplicada**; aplicar exige backup antes, ensaio e sim escrito citando o número do PR. Sem ela, moedas e formas seguem iguais e os itens respondem 503 calmo. O SQL de volta está no começo do arquivo.
   - A `030` acrescenta as moedas (22/12): uma tabela nova e vazia, `coin_ledger` (+1 por data com registro, só a data; −preço por forma trocada; `UNIQUE(user_id, source_key)`; sai com a conta), e `users.trail_shape` vazia (forma em uso). Só acrescenta. Depois de aplicar, reaplicar `scripts/sql/papel-do-app.sql`. **Aplicada em produção em 23/12/2026**, com backup e ensaio antes. Sem ela, `/api/coins` responde 503 calmo e o registro do dia segue igual.
   - A `029` acrescenta o desenho do perfil (22/12): `users.avatar_key`, uma coluna vazia que só aceita as 8 chaves fixas (CHECK) ou vazio. Nunca URL. **Aplicada em produção em 23/12/2026**, com backup e ensaio antes.
   - A `028` acrescenta senha e sessões (22/12): `users.email_verified_at` e `users.password_changed_at`, duas colunas vazias. Com `password_changed_at` preenchida, o login recusa sessões emitidas antes da troca. **Aplicada em produção em 23/12/2026**, com backup e ensaio antes.
   - A `027` acrescenta a pausa dos avisos por 24 h (`users.reminders_paused_until`, 21/12): só uma coluna vazia. **Não foi aplicada**; aplicar exige backup antes e sim escrito citando o número do PR.
   - A `026` acrescenta a missão de parar (18/12): `missions.direction` ('mais'/'menos', vazia nas antigas), `missions.urge_plan` («quando der vontade»), `missions.direction_switched_at` (troca única) `checkins.relapse` (padrão falso) e o consentimento de saúde em `users.health_consent_at`/`health_consent_version` (vazios). Só acrescenta colunas. **Não foi aplicada**; aplicar exige backup antes, ensaio e sim escrito citando o número do PR.
   - A `025` acrescenta a marca do registro de ontem (`checkins.logged_late`, 17/12): só uma coluna booleana com padrão falso. **Não foi aplicada**; aplicar exige backup antes e sim escrito citando o número do PR.
   - A `024` acrescenta as opiniões de quem usa o Nexus (13/12): uma tabela nova e vazia, `feedback` (texto até 1000, tipo opcional, sai com a conta). Só acrescenta. **Não foi aplicada**; aplicar exige backup antes e sim escrito citando o número do PR. Sem ela, `/api/feedback` responde 503 calmo.
   - A `023` acrescenta o Grande Irmão do Duo (07/12): duas tabelas novas e vazias, `duo_assistant_consents` (o aceite próprio de cada pessoa, com hora e versão) e `duo_assistant_notes` (as notas da dupla). Só acrescenta. **Não foi aplicada**; aplicar exige backup antes, sim escrito citando o número do PR e a Privacidade/Termos beta-4 no ar. Sem ela, as rotas `/api/assistant/duo` respondem 503 calmo e o Solo segue igual.
   - A `022` acrescenta a hora do último login (`users.last_login_at`, 05/12), para o painel do admin: só acrescenta, coluna vazia. **Não foi aplicada**; aplicar exige backup antes e sim escrito citando o número do PR.
   - A `021` acrescenta o contexto da missão (`missions.context`, 01/12): só acrescenta. **Não foi aplicada**; aplicar exige backup antes e sim escrito citando o número do PR.
   - A `020` alinha o banco de produção ANTIGO com as migrações (30/11): só acrescenta, e num banco novo não muda nada. **Não foi aplicada**; aplicar exige backup antes e sim escrito citando o número do PR.
2. A `019` está escrita e aprovada, mas **não foi aplicada** em produção nem no banco de teste em 28/11. Aplicar exige sim escrito citando o número do PR/deploy.
3. Rode o script do papel do app. ⚠️ **Só a versão que está neste repositório.** Cópias de antes da migração `037` (PR #124) não podem mais ser usadas: devolvem ao app a leitura das provas do aceite. Confira com `scripts/sql/037-depois.sql`: a última linha precisa começar com «ok».

   ```bash
   psql "<endereço do usuário das migrações>" -v ON_ERROR_STOP=1 -f scripts/sql/papel-do-app.sql
   ```

4. No mesmo psql, ponha a senha (o psql pergunta, nada fica escrito):

   ```
   \password nexus_app
   ```

5. No provedor, a `DATABASE_URL` do servidor passa a usar `nexus_app` e essa senha. O endereço do usuário das migrações não fica no servidor.

O script pode rodar de novo sem problema. Rode de novo **depois de cada migração nova** e **depois de cada restauração de backup**. Ele também confere se o `nexus_app` não ganhou poder a mais (e para se tiver).

### O que o servidor deixou de fazer

As rotas criavam colunas e tabelas sozinhas ao rodar (`ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`). Com o `nexus_app`, isso dá erro ("must be owner"), mesmo quando a coluna já existe. Tudo isso já está nas migrações `001` e `002`, então saiu das rotas. A estrutura do banco agora vem só das migrações.

### Teste feito (Postgres descartável, dados falsos)

Com o `nexus_app`: ler, gravar, mudar e apagar linhas funcionou; o servidor em modo produção fez cadastro, login, missão e check-in. Foram recusados: `CREATE TABLE`, tabela temporária, `DROP TABLE`, `TRUNCATE`, `ALTER TABLE`, gravar em `schema_migrations` e criar papel.

## 5. Prova do aceite (contas excluídas)

Quando a pessoa exclui a conta, na mesma transação fica uma linha em `acceptance_proofs`, por 5 anos: um código no lugar do e-mail, a impressão curta da chave usada, a versão dos Termos, a data do aceite e «18+ autodeclarado». Sem e-mail, número da conta, IP, aparelho ou data de nascimento. Conta sem aceite registrado não ganha prova, e contas apagadas antes da `037` ficam de fora.

- **O código** é o HMAC-SHA256 do e-mail em minúsculas com `ACCEPTANCE_PROOF_KEY`. A chave fica só no provedor e no gerenciador de senhas, nunca no banco nem no backup.
- **Trocar a chave:** guarde a antiga. **Perder a chave:** as provas feitas com ela não se conferem mais.
- **O app não lê a prova.** Só insere, apaga as vencidas (o banco recusa apagar uma no prazo) e lê `apagar_em`. Quem confere é o usuário das migrações.
- **Se falhar**, a conta é apagada mesmo assim. O log diz só `Acceptance proof error:` e o código (`proof_key_missing` = falta a chave, ou ela é fraca ou igual ao `JWT_SECRET` ou ao `VERTICE_SECRET`; `42P01` = falta a `037`). Ao subir sem a chave, o servidor também avisa.
- **Apagar as vencidas:** a rotina de hora em hora apaga, só com `OLD_DATA_CLEANUP=on` (`lib/old-data-cleanup.js`). A mesma rotina apaga as decisões da equipe e os resultados de denúncias com mais de 12 meses; a decisão de uma suspensão fica enquanto ela vale e por mais 12 meses depois de desfeita.

Conferir um e-mail (só lê):

```bash
npm run proof:check
```

Ele pede o e-mail e responde a versão e a data. Não escreva o e-mail no comando: ficaria no histórico do terminal. Precisa de `DATABASE_URL` (usuário das migrações) e `ACCEPTANCE_PROOF_KEY`.
