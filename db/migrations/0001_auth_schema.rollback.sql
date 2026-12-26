-- Rollback for migration 0001_auth_schema (auth schema version 1).
--
-- PREFERRED MITIGATION IS CODE ROLLBACK, NOT THIS FILE: migration 0001
-- is additive and backward compatible, so reverting the application
-- deploy while leaving this schema in place is safe and loses nothing.
-- Run this destructive rollback only when the schema itself must go,
-- via `npm run db:migrate:rollback` (which refuses unless
-- WORKBENCH_MIGRATION_ROLLBACK_CONFIRM=0001_auth_schema is set, and
-- refuses while Pending/Rejected accounts or must_change_password
-- accounts exist, because reverting would strand them).
--
-- Data destroyed by this rollback: all approval tokens, login OTPs,
-- password-reset challenges and rate-limit counters (all transient),
-- plus the must_change_password and resends columns. Users and
-- sessions are preserved. Take a backup first
-- (docs/auth-schema-migration.md).

DROP TABLE IF EXISTS workbench_rate_limits;
DROP TABLE IF EXISTS workbench_login_otps;
DROP TABLE IF EXISTS workbench_approval_tokens;
DROP TABLE IF EXISTS workbench_password_resets;

ALTER TABLE workbench_users DROP COLUMN IF EXISTS must_change_password;

-- Restore the legacy status constraint. The runner refuses to start
-- while Pending/Rejected rows exist, so this cannot fail on data.
DO $$ BEGIN
  ALTER TABLE workbench_users DROP CONSTRAINT IF EXISTS workbench_users_status_check;
  ALTER TABLE workbench_users ADD CONSTRAINT workbench_users_status_check
    CHECK (status IN ('Active', 'Disabled'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DELETE FROM workbench_schema_migrations WHERE version = 1;
