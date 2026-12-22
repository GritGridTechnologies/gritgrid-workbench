-- Rollback 0003 -> v2. Invalidate all OTPs first (no cross-purpose use
-- once the discriminator is gone). Unverified accounts cannot be
-- represented in v2 status set: move them to Rejected (blocked, safe)
-- only via explicit confirm WORKBENCH_MIGRATION_ROLLBACK_CONFIRM=0003_signup_email_verification.
UPDATE workbench_login_otps SET consumed_at = NOW() WHERE consumed_at IS NULL;
UPDATE workbench_users SET status = 'Rejected' WHERE status = 'Unverified';
DROP INDEX IF EXISTS workbench_login_otps_user_purpose_idx;
DO $$ BEGIN
  ALTER TABLE workbench_login_otps DROP CONSTRAINT IF EXISTS workbench_login_otps_purpose_check;
  ALTER TABLE workbench_users DROP CONSTRAINT IF EXISTS workbench_users_status_check;
  ALTER TABLE workbench_users ADD CONSTRAINT workbench_users_status_check
    CHECK (status IN ('Active', 'Disabled', 'Pending', 'Rejected'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE workbench_login_otps DROP COLUMN IF EXISTS purpose;
ALTER TABLE workbench_users DROP COLUMN IF EXISTS email_verified_at;
DELETE FROM workbench_schema_migrations WHERE version = 3;
