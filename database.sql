-- Safe database bootstrap for PostgreSQL installations.
-- The complete, idempotent schema is maintained as numbered migrations.
-- This file deliberately does not DROP tables or insert test users.
-- ATENÇÃO: este bootstrap aplica só 001-006. Para um banco completo, rode
-- também 007-015, 017, 018, 019, 020, 021, 022 e 023 em ordem (não existe 016).
-- Ver docs/banco-seguranca.md.
\ir migrations/001_initial_schema.sql
\ir migrations/002_user_reminder.sql
\ir migrations/003_checkin_difficult_day.sql
\ir migrations/004_mission_weekdays.sql
\ir migrations/005_community_post_reports.sql
\ir migrations/006_user_adult_confirmation.sql
