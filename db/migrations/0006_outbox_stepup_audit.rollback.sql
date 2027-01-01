-- Rollback 0006 -> v5. WARNING: drops outbox claim/backoff columns
-- and audit detail, narrows the audit action vocabulary (step-up
-- audit rows must be exported first or the constraint re-add
-- fails), and maps dead-letter rows back to failed at the attempt
-- cap so they stay unclaimable. Only via explicit operator
-- decision with a backup; never automatic.
UPDATE workbench_notification_outbox
  SET status = 'failed', attempts = GREATEST(attempts, 5)
  WHERE status = 'dead';
ALTER TABLE workbench_notification_outbox
  DROP CONSTRAINT IF EXISTS workbench_notification_outbox_status_check;
ALTER TABLE workbench_notification_outbox
  ADD CONSTRAINT workbench_notification_outbox_status_check CHECK (status IN
    ('pending', 'sent', 'failed'));
DROP INDEX IF EXISTS workbench_notification_outbox_claim_idx;
ALTER TABLE workbench_notification_outbox DROP COLUMN IF EXISTS claim_token;
ALTER TABLE workbench_notification_outbox DROP COLUMN IF EXISTS claimed_at;
ALTER TABLE workbench_notification_outbox DROP COLUMN IF EXISTS next_attempt_at;
ALTER TABLE workbench_owner_audit DROP COLUMN IF EXISTS detail;
ALTER TABLE workbench_owner_audit
  DROP CONSTRAINT IF EXISTS workbench_owner_audit_action_check;
ALTER TABLE workbench_owner_audit
  ADD CONSTRAINT workbench_owner_audit_action_check CHECK (action IN
    ('promote-initiated', 'promote-executed', 'demote-initiated',
     'demote-countersigned', 'demote-executed', 'request-rejected',
     'promote-initiate-denied', 'demote-initiate-denied',
     'demote-countersign-denied', 'request-reject-denied',
     'promote-execute-denied', 'demote-execute-denied',
     'signup-approved', 'signup-rejected', 'signup-decision-denied'));
DELETE FROM workbench_schema_migrations WHERE version = 6;
