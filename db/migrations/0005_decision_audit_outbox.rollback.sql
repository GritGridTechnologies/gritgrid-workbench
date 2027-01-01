-- Rollback 0005 -> v4. WARNING: drops the notification outbox and
-- narrows the audit action vocabulary; audit rows using the new
-- actions must be exported first or the constraint re-add fails.
-- Only via explicit operator decision with a backup; never automatic.
DROP TABLE IF EXISTS workbench_notification_outbox;
ALTER TABLE workbench_owner_audit
  DROP CONSTRAINT IF EXISTS workbench_owner_audit_action_check;
ALTER TABLE workbench_owner_audit
  ADD CONSTRAINT workbench_owner_audit_action_check CHECK (action IN
    ('promote-initiated', 'promote-executed', 'demote-initiated',
     'demote-countersigned', 'demote-executed', 'request-rejected'));
DELETE FROM workbench_schema_migrations WHERE version = 5;
