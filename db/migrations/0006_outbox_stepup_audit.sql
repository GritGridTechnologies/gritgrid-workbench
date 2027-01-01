-- Migration 0006_outbox_stepup_audit (auth schema version 6)
-- #82 successor on frozen gritgrid-workbench #82. DRAFT CODE ONLY:
-- applying this migration is a separate owner-approved operation;
-- GPT G-Q2-1..9 ratification remains owed.
--
-- Adds, additively:
--   * workbench_owner_audit.detail + step-up failure actions, so a
--     failed/rate-limited step-up re-auth is durable append-only
--     audit (actor + sanitised action context), not console-only.
--   * Outbox claim fencing: claim_token/claimed_at lease a claimed
--     row to exactly one retry worker, next_attempt_at schedules
--     backoff, and status 'dead' is the terminal dead-letter state
--     at the attempt cap / for unknown kinds. Claiming no longer
--     burns an attempt; only a fenced finalize counts one.
-- Existing rows are preserved; pending/failed rows keep a
-- five-minute lease from their last update before first reclaim.
ALTER TABLE workbench_owner_audit
  DROP CONSTRAINT IF EXISTS workbench_owner_audit_action_check;
ALTER TABLE workbench_owner_audit
  ADD CONSTRAINT workbench_owner_audit_action_check CHECK (action IN
    ('promote-initiated', 'promote-executed', 'demote-initiated',
     'demote-countersigned', 'demote-executed', 'request-rejected',
     'promote-initiate-denied', 'demote-initiate-denied',
     'demote-countersign-denied', 'request-reject-denied',
     'promote-execute-denied', 'demote-execute-denied',
     'signup-approved', 'signup-rejected', 'signup-decision-denied',
     'step-up-failed', 'step-up-rate-limited'));
ALTER TABLE workbench_owner_audit
  ADD COLUMN IF NOT EXISTS detail TEXT;

ALTER TABLE workbench_notification_outbox
  ADD COLUMN IF NOT EXISTS claim_token TEXT;
ALTER TABLE workbench_notification_outbox
  ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE workbench_notification_outbox
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
UPDATE workbench_notification_outbox
  SET next_attempt_at = updated_at + interval '5 minutes'
  WHERE status IN ('pending', 'failed');
ALTER TABLE workbench_notification_outbox
  DROP CONSTRAINT IF EXISTS workbench_notification_outbox_status_check;
ALTER TABLE workbench_notification_outbox
  ADD CONSTRAINT workbench_notification_outbox_status_check CHECK (status IN
    ('pending', 'sent', 'failed', 'dead'));
CREATE INDEX IF NOT EXISTS workbench_notification_outbox_claim_idx
  ON workbench_notification_outbox (status, next_attempt_at, created_at);

INSERT INTO workbench_schema_migrations (version, name)
VALUES (6, '0006_outbox_stepup_audit')
ON CONFLICT (version) DO NOTHING;
