-- Rollback 0008 -> v7. WARNING: drops the event_id shape check;
-- malformed identities normalised to NULL by 0008 are NOT
-- restored (they covered nobody; recovery re-sends at-least-once).
-- Only via explicit operator decision with a backup; never
-- automatic. Never execute against a real database as part of
-- review/test work.
--
-- Identity-checked (R581B-1, GPT 8299699595): schema-pinned to
-- public like the forward migration; refuses unless the ledger
-- row is exactly version 8 / 0008_event_identity_check AND the
-- constraint on the public outbox is exactly the canonical
-- validated CHECK 0008 added. A weaker/foreign same-named
-- constraint or wrong-name ledger is left untouched.
DO $$
DECLARE
  existing_def TEXT;
  ledger_name TEXT;
  expected_def CONSTANT TEXT :=
    'CHECK (((event_id IS NULL) OR (event_id ~ '
    || '''^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$''::text)))';
BEGIN
  SELECT name INTO ledger_name
  FROM public.workbench_schema_migrations WHERE version = 8;
  IF NOT FOUND OR ledger_name <> '0008_event_identity_check' THEN
    RAISE EXCEPTION
      'rollback 0008 refused: version 8 ledger is %, expected 0008_event_identity_check',
      COALESCE(ledger_name, '<absent>');
  END IF;
  SELECT pg_get_constraintdef(oid) INTO existing_def
  FROM pg_constraint
  WHERE conname = 'workbench_notification_outbox_event_id_check'
    AND conrelid = 'public.workbench_notification_outbox'::regclass
    AND contype = 'c' AND convalidated;
  IF existing_def IS NULL OR existing_def <> expected_def THEN
    RAISE EXCEPTION
      'rollback 0008 refused: constraint definition mismatch: %',
      COALESCE(existing_def, '<absent>');
  END IF;
  ALTER TABLE public.workbench_notification_outbox
    DROP CONSTRAINT workbench_notification_outbox_event_id_check;
  DELETE FROM public.workbench_schema_migrations
  WHERE version = 8 AND name = '0008_event_identity_check';
END $$;
