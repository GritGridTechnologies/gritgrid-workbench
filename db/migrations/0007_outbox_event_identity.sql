-- Migration 0007_outbox_event_identity (auth schema version 7)
-- #90 successor on frozen gritgrid-workbench #89. DRAFT CODE ONLY:
-- applying this migration is a separate owner-approved operation;
-- GPT G-Q2-1..9 ratification remains owed.
--
-- Adds, additively:
--   * workbench_notification_outbox.event_id: shared event identity
--     binding an incomplete-owner obligation row to its recipient
--     rows (R551J-2), so recovery coverage joins on the event --
--     never subject/body/time, which a repeat identical notice
--     would falsely satisfy. Nullable: legacy rows keep NULL and
--     cover nobody (recovery re-sends, at-least-once).
ALTER TABLE workbench_notification_outbox
  ADD COLUMN IF NOT EXISTS event_id TEXT;
CREATE INDEX IF NOT EXISTS workbench_notification_outbox_event_idx
  ON workbench_notification_outbox (event_id)
  WHERE event_id IS NOT NULL;

INSERT INTO workbench_schema_migrations (version, name)
VALUES (7, '0007_outbox_event_identity')
ON CONFLICT (version) DO NOTHING;
