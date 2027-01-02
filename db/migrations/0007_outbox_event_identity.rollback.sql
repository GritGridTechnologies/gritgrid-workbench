-- Rollback 0007 -> v6. WARNING: drops the outbox event identity;
-- incomplete-owner obligations then cover nobody and recovery
-- re-sends to every owner (at-least-once, duplicates possible).
-- Only via explicit operator decision with a backup; never
-- automatic.
DROP INDEX IF EXISTS workbench_notification_outbox_event_idx;
ALTER TABLE workbench_notification_outbox DROP COLUMN IF EXISTS event_id;
DELETE FROM workbench_schema_migrations WHERE version = 7;
