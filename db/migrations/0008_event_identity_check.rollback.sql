-- Rollback 0008 -> v7. WARNING: drops the event_id shape check;
-- malformed identities normalised to NULL by 0008 are NOT
-- restored (they covered nobody; recovery re-sends at-least-once).
-- Only via explicit operator decision with a backup; never
-- automatic.
ALTER TABLE workbench_notification_outbox
  DROP CONSTRAINT IF EXISTS workbench_notification_outbox_event_id_check;
DELETE FROM workbench_schema_migrations WHERE version = 8;
