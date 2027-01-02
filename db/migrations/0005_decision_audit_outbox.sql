-- Migration 0005_decision_audit_outbox (auth schema version 5)
-- #77 successor on frozen gritgrid-workbench #76. DRAFT CODE ONLY:
-- applying this migration is a separate owner-approved operation;
-- GPT G-Q2-1..9 ratification remains owed.
--
-- Adds, additively:
--   * Wider workbench_owner_audit action vocabulary: actor-named
--     signup decisions (signup-approved / signup-rejected /
--     signup-decision-denied) and governance denials
--     (*-denied), written in the same statement as the transition
--     or refusal. Existing rows are untouched.
--   * workbench_notification_outbox: durable record of non-secret
--     notification mail (owner-change, approval-request,
--     acceptance, rejection), written before the send attempt and
--     marked sent/failed after. Secret-bearing mail (OTP, reset)
--     is never queued at rest. No retry worker ships in this PR;
--     pending/failed rows are the explicit owed-retry surface.
-- Repair-reapply safety (proof 8303387823, WB105): the vocabulary
-- below already includes the step-up actions 0006 adds, so the
-- runner repair path (reapply all on a recorded-v8 database whose
-- audit already holds step-up rows) never narrows the constraint
-- below existing rows. 0004-0008 are still draft/unapplied in
-- production; any disposable/preview database that applied the
-- earlier 0005 text will checksum-refuse fail-closed and must be
-- resolved manually, never by editing its ledger.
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

CREATE TABLE IF NOT EXISTS workbench_notification_outbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN
    ('approval-request', 'acceptance', 'rejection', 'owner-change')),
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'failed')),
  attempts INT NOT NULL DEFAULT 0,
  last_reason TEXT,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS workbench_notification_outbox_status_idx
  ON workbench_notification_outbox (status, created_at);

INSERT INTO workbench_schema_migrations (version, name)
VALUES (5, '0005_decision_audit_outbox')
ON CONFLICT (version) DO NOTHING;
