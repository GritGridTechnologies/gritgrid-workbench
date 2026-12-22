-- Rollback for migration 0002_password_reset_purpose (auth schema v2 -> v1).
--
-- PREFERRED MITIGATION IS CODE ROLLBACK, NOT THIS FILE: migration 0002
-- is additive; the previous build runs against the v2 schema (its
-- inserts take the column default) and no data is lost. Run this only
-- when the purpose column itself must go, via
-- `npm run db:migrate:rollback` with
-- WORKBENCH_MIGRATION_ROLLBACK_CONFIRM=0002_password_reset_purpose.
--
-- All outstanding reset tokens of BOTH purposes are invalidated first:
-- without the discriminator they must not become cross-purpose
-- consumable by an older build. Users re-sign-in (forced change) or
-- re-request a reset link. Accounts, sessions and used-token history
-- rows are preserved. Take a backup first
-- (docs/auth-schema-migration.md). After this rollback the current
-- build fails closed (expects version 2) until 0002 is re-applied or
-- the code is rolled back too — plan both together.

UPDATE workbench_password_resets SET used_at = NOW() WHERE used_at IS NULL;

DROP INDEX IF EXISTS workbench_password_resets_user_purpose_idx;

DO $$ BEGIN
  ALTER TABLE workbench_password_resets
    DROP CONSTRAINT IF EXISTS workbench_password_resets_purpose_check;
EXCEPTION WHEN undefined_object THEN NULL; END $$;

ALTER TABLE workbench_password_resets DROP COLUMN IF EXISTS purpose;

DELETE FROM workbench_schema_migrations WHERE version = 2;
