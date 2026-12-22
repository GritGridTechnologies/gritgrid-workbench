-- Migration 0003_signup_email_verification (auth schema version 3)
-- Owner-confirmed signup policy: chosen password hashed at creation,
-- single-use expiring email OTP verification, then PENDING_APPROVAL
-- (status 'Pending'); no session/protected access before OWNER approval.
-- Adds 'Unverified' status, email_verified_at, and a persisted OTP
-- purpose discriminator (LOGIN vs SIGNUP_VERIFY) enforced at issuance
-- and consumption, mirroring the 0002 reset-purpose pattern.
-- Outstanding OTPs predate the discriminator: invalidate them all so a
-- pre-upgrade login code can never be consumed as signup verification.
UPDATE workbench_login_otps SET consumed_at = NOW() WHERE consumed_at IS NULL;
ALTER TABLE workbench_users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
DO $$ BEGIN
  ALTER TABLE workbench_users DROP CONSTRAINT IF EXISTS workbench_users_status_check;
  ALTER TABLE workbench_users ADD CONSTRAINT workbench_users_status_check
    CHECK (status IN ('Active', 'Disabled', 'Pending', 'Rejected', 'Unverified'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE workbench_login_otps
  ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'LOGIN';
DO $$ BEGIN
  ALTER TABLE workbench_login_otps DROP CONSTRAINT IF EXISTS workbench_login_otps_purpose_check;
  ALTER TABLE workbench_login_otps ADD CONSTRAINT workbench_login_otps_purpose_check
    CHECK (purpose IN ('LOGIN', 'SIGNUP_VERIFY'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS workbench_login_otps_user_purpose_idx
  ON workbench_login_otps (user_id, purpose);
INSERT INTO workbench_schema_migrations (version, name)
VALUES (3, '0003_signup_email_verification')
ON CONFLICT (version) DO NOTHING;
