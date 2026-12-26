-- Migration 0002_password_reset_purpose (auth schema version 2)
--
-- Adds an explicit purpose discriminator to workbench_password_resets
-- so forced first-login challenges and emailed forgot-password tokens
-- can never be consumed by each other's flow (GPT R1 review on PR #12,
-- comment 7962047119):
--   * 'FORCED_FIRST_LOGIN' — issued only after temporary password +
--     emailed OTP; consumable only while the account is Active and
--     still must_change_password.
--   * 'FORGOT_PASSWORD' — emailed link issued only to an eligible
--     Active account not in forced change; consumable only while the
--     account is still Active and not in forced change.
-- Enforcement lives in lib/auth-flow.ts (passwordResetRejection) and
-- lib/auth-server.ts (issuance + consumption); this migration only
-- persists the discriminator and constrains its values.
--
-- Pre-existing rows predate the discriminator, so their true purpose
-- is unknowable: every outstanding (unused) token is invalidated here
-- rather than guessed. Affected users sign in again (forced change
-- re-issues after password+OTP) or re-request a reset link. Tokens
-- are 15-minute single-use challenges, so this is a bounded,
-- announced-by-preflight inconvenience, never an account lockout.
-- The column default 'FORCED_FIRST_LOGIN' exists only so a
-- not-yet-upgraded build inserting without purpose during the
-- migrate-first/deploy-second window cannot mint a consumable
-- forgot-password token: the new consumption gate additionally
-- requires must_change_password for that purpose, which a
-- forgot-eligible account does not have. New code always sets
-- purpose explicitly.
--
-- Applied explicitly through scripts/migrate.mjs in one transaction,
-- after 0001. The application never runs DDL; it verifies version 2
-- (db/auth-schema.json) and fails closed until this has run.
-- Preflight/backup/rollback procedure: docs/auth-schema-migration.md.

ALTER TABLE workbench_password_resets
  ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'FORCED_FIRST_LOGIN';

DO $$ BEGIN
  ALTER TABLE workbench_password_resets DROP CONSTRAINT IF EXISTS workbench_password_resets_purpose_check;
  ALTER TABLE workbench_password_resets ADD CONSTRAINT workbench_password_resets_purpose_check
    CHECK (purpose IN ('FORCED_FIRST_LOGIN', 'FORGOT_PASSWORD'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Invalidate every outstanding pre-discriminator token (see header).
UPDATE workbench_password_resets SET used_at = NOW() WHERE used_at IS NULL;

-- Purpose-scoped invalidation/lookup by account.
CREATE INDEX IF NOT EXISTS workbench_password_resets_user_purpose_idx
  ON workbench_password_resets (user_id, purpose);

-- Record this version last, inside the same transaction as the DDL.
INSERT INTO workbench_schema_migrations (version, name)
VALUES (2, '0002_password_reset_purpose')
ON CONFLICT (version) DO NOTHING;
