-- Migration 0001_auth_schema (auth schema version 1)
--
-- THE canonical, authoritative definition of the Workbench auth schema.
-- This file — applied explicitly through scripts/migrate.mjs
-- (`npm run db:migrate`) in a single transaction — is the only supported
-- way to create or upgrade these tables. The application never runs DDL
-- at startup or during requests; it verifies the recorded schema
-- version (db/auth-schema.json) and fails closed if this migration has
-- not been applied. Seed scripts likewise refuse to run before it.
--
-- Safe starting points (all converge to the same final schema):
--   * an empty database;
--   * the legacy main-branch schema (workbench_users + workbench_sessions,
--     status CHECK limited to Active/Disabled, no must_change_password);
--   * a partial schema left by the old runtime DDL or db/schema.sql
--     (some of approval/OTP/rate-limit tables present, resends missing).
-- Existing rows are preserved: every statement is additive or widens a
-- constraint. Re-running through the runner is a no-op once version 1
-- is recorded (checksum-verified); the statements below are also
-- individually idempotent so a manual single-transaction apply converges.
--
-- Preflight/backup/rollback procedure: docs/auth-schema-migration.md.

-- Version ledger. The runner records the file checksum in the same
-- transaction; a manual apply leaves checksum NULL (reported by
-- `npm run db:migrate:check`, never silently trusted as identical).
CREATE TABLE IF NOT EXISTS workbench_schema_migrations (
  version INT PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workbench_users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('OWNER', 'MANAGER', 'EMPLOYEE')),
  status TEXT NOT NULL DEFAULT 'Active'
    CHECK (status IN ('Active', 'Disabled', 'Pending', 'Rejected')),
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at TIMESTAMPTZ
);

-- Forced first-login password change for provisioned owners.
-- Existing rows default FALSE, so current accounts are untouched.
ALTER TABLE workbench_users
  ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;

-- Widen the status check on pre-existing tables (Pending/Rejected for
-- sign-up approval). The runner preflight refuses to start if any
-- existing status value falls outside the widened set.
DO $$ BEGIN
  ALTER TABLE workbench_users DROP CONSTRAINT IF EXISTS workbench_users_status_check;
  ALTER TABLE workbench_users ADD CONSTRAINT workbench_users_status_check
    CHECK (status IN ('Active', 'Disabled', 'Pending', 'Rejected'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Case-insensitive email uniqueness. The runner preflight reports
-- duplicate LOWER(email) groups and aborts before any DDL if present.
CREATE UNIQUE INDEX IF NOT EXISTS workbench_users_email_lower_idx
  ON workbench_users (LOWER(email));

CREATE TABLE IF NOT EXISTS workbench_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES workbench_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS workbench_sessions_user_idx
  ON workbench_sessions (user_id);

CREATE INDEX IF NOT EXISTS workbench_sessions_expiry_idx
  ON workbench_sessions (expires_at);

-- Single-use forced password-reset challenges (hash at rest).
CREATE TABLE IF NOT EXISTS workbench_password_resets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES workbench_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS workbench_password_resets_user_idx
  ON workbench_password_resets (user_id);

-- Single-use owner approval/rejection link nonces.
CREATE TABLE IF NOT EXISTS workbench_approval_tokens (
  nonce TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES workbench_users(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('approve', 'reject')),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS workbench_approval_tokens_user_idx
  ON workbench_approval_tokens (user_id);

-- Email OTP login challenges (code HMAC-hashed at rest).
CREATE TABLE IF NOT EXISTS workbench_login_otps (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES workbench_users(id) ON DELETE CASCADE,
  challenge_hash TEXT NOT NULL UNIQUE,
  code_hash TEXT NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  resends INT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Resend counter for OTP tables created before it existed. Resends
-- neither reset attempts nor extend expiry (enforced in app code).
ALTER TABLE workbench_login_otps
  ADD COLUMN IF NOT EXISTS resends INT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS workbench_login_otps_user_idx
  ON workbench_login_otps (user_id);

-- DB-backed fixed-window rate limits, shared across serverless
-- instances. Keys are stored only as SHA-256 hashes (they embed IP/email).
CREATE TABLE IF NOT EXISTS workbench_rate_limits (
  key_hash TEXT PRIMARY KEY,
  window_start TIMESTAMPTZ NOT NULL,
  count INT NOT NULL DEFAULT 0
);

-- Record this version last, inside the same transaction as the DDL, so
-- the ledger can never claim a schema that was not fully applied.
INSERT INTO workbench_schema_migrations (version, name)
VALUES (1, '0001_auth_schema')
ON CONFLICT (version) DO NOTHING;
