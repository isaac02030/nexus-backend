-- Formato do banco de produção ANTIGO (só a estrutura, sem nenhum dado),
-- montado da leitura do catálogo de 30/11. Usado só pelo teste da migração
-- 020 num Postgres descartável. Tamanhos de varchar desconhecidos: 255.
-- Tabelas antigas sem leitura de índices ficam só com a chave primária
-- (o pior caso para a 020).
CREATE TABLE assistant_contexts (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  mission_id INTEGER NOT NULL,
  summary TEXT NOT NULL,
  expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);
CREATE TABLE checkins (
  id SERIAL PRIMARY KEY,
  mission_id INTEGER,
  user_id INTEGER,
  day_number INTEGER NOT NULL,
  completed BOOLEAN DEFAULT false,
  note TEXT,
  created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT now(),
  is_difficult BOOLEAN NOT NULL DEFAULT false
);
CREATE TABLE communities (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  slug VARCHAR(255) NOT NULL,
  description TEXT,
  category VARCHAR(255) NOT NULL,
  cover_color VARCHAR(255) DEFAULT '#FF5C00'::character varying,
  icon VARCHAR(255) DEFAULT '⚡'::character varying,
  created_by INTEGER,
  is_default BOOLEAN DEFAULT false,
  min_rank VARCHAR(255) DEFAULT 'recruta'::character varying,
  member_count INTEGER DEFAULT 0,
  created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT now(),
  area VARCHAR(255)
);
CREATE TABLE community_comment_reports (
  id SERIAL PRIMARY KEY,
  comment_id INTEGER NOT NULL,
  reporter_id INTEGER NOT NULL,
  reason VARCHAR(255) NOT NULL,
  details TEXT,
  fast_track BOOLEAN NOT NULL DEFAULT false,
  hid_comment_at TIMESTAMP WITH TIME ZONE,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);
CREATE TABLE community_comment_supports (
  id SERIAL PRIMARY KEY,
  comment_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);
CREATE TABLE community_comments (
  id SERIAL PRIMARY KEY,
  post_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  hidden_at TIMESTAMP WITH TIME ZONE,
  hidden_reason VARCHAR(255),
  restored_at TIMESTAMP WITH TIME ZONE
);
CREATE TABLE community_marathon_checkins (
  id SERIAL PRIMARY KEY,
  community_mission_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  day_date DATE NOT NULL,
  day_number INTEGER NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);
CREATE TABLE community_members (
  id SERIAL PRIMARY KEY,
  community_id INTEGER,
  user_id INTEGER,
  rank VARCHAR(255) DEFAULT 'recruta'::character varying,
  missions_done INTEGER DEFAULT 0,
  total_days INTEGER DEFAULT 0,
  joined_at TIMESTAMP WITHOUT TIME ZONE DEFAULT now()
);
CREATE TABLE community_mission_participants (
  id SERIAL PRIMARY KEY,
  community_mission_id INTEGER,
  user_id INTEGER,
  score INTEGER DEFAULT 0,
  completed BOOLEAN DEFAULT false,
  joined_at TIMESTAMP WITHOUT TIME ZONE DEFAULT now()
);
CREATE TABLE community_missions (
  id SERIAL PRIMARY KEY,
  community_id INTEGER,
  title VARCHAR(255) NOT NULL,
  description TEXT,
  mode VARCHAR(255) DEFAULT 'solo'::character varying,
  scope VARCHAR(255) DEFAULT 'local'::character varying,
  duration_days INTEGER DEFAULT 30,
  max_participants INTEGER,
  status VARCHAR(255) DEFAULT 'open'::character varying,
  created_by INTEGER,
  starts_at TIMESTAMP WITHOUT TIME ZONE,
  ends_at TIMESTAMP WITHOUT TIME ZONE,
  created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT now(),
  start_day DATE
);
CREATE TABLE community_post_reports (
  id SERIAL PRIMARY KEY,
  post_id INTEGER NOT NULL,
  reporter_id INTEGER NOT NULL,
  reason VARCHAR(255) NOT NULL,
  details TEXT,
  fast_track BOOLEAN NOT NULL DEFAULT false,
  hid_post_at TIMESTAMP WITH TIME ZONE,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);
CREATE TABLE community_post_supports (
  id SERIAL PRIMARY KEY,
  post_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);
CREATE TABLE community_posts (
  id SERIAL PRIMARY KEY,
  community_id INTEGER,
  user_id INTEGER,
  content TEXT NOT NULL,
  likes INTEGER DEFAULT 0,
  created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT now(),
  hidden_at TIMESTAMP WITH TIME ZONE,
  hidden_reason VARCHAR(255),
  restored_at TIMESTAMP WITH TIME ZONE
);
CREATE TABLE message_reports (
  id SERIAL PRIMARY KEY,
  message_id INTEGER NOT NULL,
  reporter_id INTEGER NOT NULL,
  reason VARCHAR(255) NOT NULL,
  details TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);
CREATE TABLE messages (
  id SERIAL PRIMARY KEY,
  mission_id INTEGER,
  sender_id INTEGER,
  content TEXT NOT NULL,
  created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT now()
);
CREATE TABLE mission_invites (
  id SERIAL PRIMARY KEY,
  mission_id INTEGER NOT NULL,
  created_by INTEGER NOT NULL,
  kind VARCHAR(255) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  used_at TIMESTAMP WITH TIME ZONE,
  used_by INTEGER,
  canceled_at TIMESTAMP WITH TIME ZONE
);
CREATE TABLE mission_matches (
  id SERIAL PRIMARY KEY,
  mission_a_id INTEGER NOT NULL,
  mission_b_id INTEGER NOT NULL,
  mode VARCHAR(255) NOT NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'active'::character varying,
  started_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT now(),
  ended_at TIMESTAMP WITHOUT TIME ZONE,
  created_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT now()
);
CREATE TABLE missions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER,
  partner_id INTEGER,
  title VARCHAR(255) NOT NULL,
  category VARCHAR(255) NOT NULL,
  description TEXT,
  level VARCHAR(255) DEFAULT 'iniciante'::character varying,
  mode VARCHAR(255) DEFAULT 'solo'::character varying,
  duration_days INTEGER DEFAULT 30,
  user_score INTEGER DEFAULT 0,
  partner_score INTEGER DEFAULT 0,
  status VARCHAR(255) DEFAULT 'waiting'::character varying,
  started_at TIMESTAMP WITHOUT TIME ZONE,
  ends_at TIMESTAMP WITHOUT TIME ZONE,
  created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT now(),
  user_contact VARCHAR(255),
  partner_contact VARCHAR(255),
  daily_minimum VARCHAR(255),
  commitment_window VARCHAR(255),
  why_it_matters TEXT,
  fallback_plan TEXT,
  study_focus VARCHAR(255),
  study_current_stage VARCHAR(255),
  study_target_outcome TEXT,
  proof_mode VARCHAR(255),
  match_preference VARCHAR(255),
  partner_started_at TIMESTAMP WITHOUT TIME ZONE,
  pair_started_at TIMESTAMP WITHOUT TIME ZONE,
  merged_into_id INTEGER,
  mission_weekdays SMALLINT[],
  area VARCHAR(255),
  subject VARCHAR(255)
);
CREATE TABLE notification_log (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  mission_id INTEGER NOT NULL,
  kind VARCHAR(255) NOT NULL,
  sent_on DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT now()
);
CREATE TABLE push_subscriptions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT now()
);
CREATE TABLE schema_migrations (
  version VARCHAR(255) NOT NULL PRIMARY KEY,
  applied_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT now()
);
CREATE TABLE user_blocks (
  id SERIAL PRIMARY KEY,
  blocker_id INTEGER NOT NULL,
  blocked_id INTEGER NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);
CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  username VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL,
  password VARCHAR(255) NOT NULL,
  bio TEXT,
  created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT now(),
  updated_at TIMESTAMP WITHOUT TIME ZONE DEFAULT now(),
  avatar_url TEXT,
  reminder_time TIME WITHOUT TIME ZONE,
  timezone TEXT,
  adult_confirmed_at TIMESTAMP WITH TIME ZONE,
  note_consent BOOLEAN,
  note_consent_at TIMESTAMP WITH TIME ZONE,
  note_consent_version VARCHAR(255),
  terms_version VARCHAR(255),
  terms_accepted_at TIMESTAMP WITH TIME ZONE,
  privacy_version VARCHAR(255),
  privacy_accepted_at TIMESTAMP WITH TIME ZONE,
  reminders_opt_in BOOLEAN,
  reminders_opt_in_at TIMESTAMP WITH TIME ZONE,
  reminders_opt_in_version VARCHAR(255),
  news_opt_in BOOLEAN,
  news_opt_in_at TIMESTAMP WITH TIME ZONE,
  news_opt_in_version VARCHAR(255),
  message_notice_opt_in BOOLEAN,
  message_notice_opt_in_at TIMESTAMP WITH TIME ZONE,
  message_notice_opt_in_version VARCHAR(255)
);
CREATE UNIQUE INDEX checkins_mission_id_user_id_day_number_key ON public.checkins USING btree (mission_id, user_id, day_number);
CREATE INDEX idx_checkins_mission ON public.checkins USING btree (mission_id);
CREATE INDEX idx_checkins_user_mission ON public.checkins USING btree (user_id, mission_id, day_number);
CREATE UNIQUE INDEX communities_slug_key ON public.communities USING btree (slug);
CREATE INDEX idx_communities_area ON public.communities USING btree (area);
CREATE UNIQUE INDEX community_members_community_id_user_id_key ON public.community_members USING btree (community_id, user_id);
CREATE INDEX idx_cm_community ON public.community_members USING btree (community_id);
CREATE INDEX idx_cm_user ON public.community_members USING btree (user_id);
CREATE INDEX idx_community_posts_feed ON public.community_posts USING btree (community_id, created_at DESC, id DESC);
CREATE INDEX idx_community_posts_hidden ON public.community_posts USING btree (hidden_at) WHERE (hidden_at IS NOT NULL);
CREATE INDEX idx_community_posts_recent ON public.community_posts USING btree (community_id, created_at DESC);
CREATE INDEX idx_cp_community ON public.community_posts USING btree (community_id);
CREATE INDEX idx_missions_match_pool ON public.missions USING btree (status, category, match_preference, level);
CREATE INDEX idx_missions_partner ON public.missions USING btree (partner_id);
CREATE INDEX idx_missions_status ON public.missions USING btree (status);
CREATE INDEX idx_missions_user ON public.missions USING btree (user_id);
CREATE UNIQUE INDEX users_email_key ON public.users USING btree (email);
CREATE UNIQUE INDEX users_username_key ON public.users USING btree (username);
CREATE UNIQUE INDEX assistant_contexts_user_id_mission_id_key ON public.assistant_contexts USING btree (user_id, mission_id);
CREATE INDEX idx_assistant_contexts_expiry ON public.assistant_contexts USING btree (expires_at);
CREATE INDEX idx_assistant_contexts_user ON public.assistant_contexts USING btree (user_id);
CREATE UNIQUE INDEX community_comment_reports_comment_id_reporter_id_key ON public.community_comment_reports USING btree (comment_id, reporter_id);
CREATE INDEX idx_community_comment_reports_comment ON public.community_comment_reports USING btree (comment_id);
CREATE INDEX idx_community_comment_reports_reporter ON public.community_comment_reports USING btree (reporter_id);
CREATE UNIQUE INDEX community_comment_supports_comment_id_user_id_key ON public.community_comment_supports USING btree (comment_id, user_id);
CREATE INDEX idx_community_comment_supports_comment ON public.community_comment_supports USING btree (comment_id);
CREATE INDEX idx_community_comment_supports_user ON public.community_comment_supports USING btree (user_id);
CREATE INDEX idx_community_comments_post ON public.community_comments USING btree (post_id, created_at, id);
CREATE INDEX idx_community_comments_user ON public.community_comments USING btree (user_id);
CREATE UNIQUE INDEX community_marathon_checkins_community_mission_id_user_id_da_key ON public.community_marathon_checkins USING btree (community_mission_id, user_id, day_date);
CREATE INDEX idx_marathon_checkins_mission_day ON public.community_marathon_checkins USING btree (community_mission_id, day_number);
CREATE INDEX idx_marathon_checkins_user ON public.community_marathon_checkins USING btree (user_id);
CREATE UNIQUE INDEX community_post_reports_post_id_reporter_id_key ON public.community_post_reports USING btree (post_id, reporter_id);
CREATE INDEX idx_community_post_reports_reporter ON public.community_post_reports USING btree (reporter_id, created_at DESC);
CREATE UNIQUE INDEX community_post_supports_post_id_user_id_key ON public.community_post_supports USING btree (post_id, user_id);
CREATE INDEX idx_community_post_supports_recent ON public.community_post_supports USING btree (post_id, created_at);
CREATE INDEX idx_community_post_supports_user ON public.community_post_supports USING btree (user_id);
CREATE INDEX idx_message_reports_reporter ON public.message_reports USING btree (reporter_id, created_at DESC);
CREATE UNIQUE INDEX message_reports_message_id_reporter_id_key ON public.message_reports USING btree (message_id, reporter_id);
CREATE INDEX idx_mission_invites_mission ON public.mission_invites USING btree (mission_id);
CREATE INDEX idx_mission_invites_used_by ON public.mission_invites USING btree (used_by);
CREATE UNIQUE INDEX mission_invites_token_hash_key ON public.mission_invites USING btree (token_hash);
CREATE INDEX idx_user_blocks_blocked ON public.user_blocks USING btree (blocked_id);
CREATE UNIQUE INDEX user_blocks_blocker_id_blocked_id_key ON public.user_blocks USING btree (blocker_id, blocked_id);
