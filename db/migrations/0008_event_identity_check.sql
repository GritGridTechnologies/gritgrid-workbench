-- Migration 0008_event_identity_check (auth schema version 8)
-- #91 successor on frozen gritgrid-workbench #90. DRAFT CODE ONLY:
-- applying this migration is a separate owner-approved operation;
-- GPT G-Q2-1..9 ratification remains owed.
--
-- Constrains workbench_notification_outbox.event_id (R571P-3):
-- non-NULL values must be canonical lowercase v4 UUIDs, exactly
-- the shape the flow generates internally, so an empty/reused/
-- malformed identity can never conflate distinct notices or
-- falsely cover a missing owner. Pre-existing malformed values
-- are first normalised to NULL (legacy): they cover nobody, and
-- a legacy obligation is assigned a durable UUID on first claim
-- (R571P-2) instead of matching nothing forever.
UPDATE workbench_notification_outbox
SET event_id = NULL
WHERE event_id IS NOT NULL
  AND event_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'workbench_notification_outbox_event_id_check'
  ) THEN
    ALTER TABLE workbench_notification_outbox
      ADD CONSTRAINT workbench_notification_outbox_event_id_check
      CHECK (event_id IS NULL OR event_id ~
        '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$');
  END IF;
END $$;

INSERT INTO workbench_schema_migrations (version, name)
VALUES (8, '0008_event_identity_check')
ON CONFLICT (version) DO NOTHING;
