-- Migration 0008_event_identity_check (auth schema version 8)
-- #91 successor on frozen gritgrid-workbench #90; constraint
-- guard relation-scoped in #92 (GPT 8299464430 P3); definition,
-- ledger-identity and schema pinning in #93 successor
-- (GPT 8299699595 R581C-2/C-3, Astra R576F-2/R581C-2/C-3).
-- DRAFT CODE ONLY:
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
--
-- Schema pinning (R581C-3): every target is qualified to the
-- public schema -- the schema migrations 0001-0007 create under
-- the runner's default search_path -- so a hostile/mis-set
-- search_path with shadow relations cannot redirect this
-- migration or its ledger row. A database whose auth tables do
-- not live in public fails loudly here instead of recording
-- version 8 against the wrong relations.
UPDATE public.workbench_notification_outbox
SET event_id = NULL
WHERE event_id IS NOT NULL
  AND event_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
DO $$
DECLARE
  existing_def TEXT;
  ledger_name TEXT;
  expected_def CONSTANT TEXT :=
    'CHECK (((event_id IS NULL) OR (event_id ~ '
    || '''^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$''::text)))';
BEGIN
  -- Ledger identity (R581C-2): a pre-existing version-8 row under
  -- any other name is not this migration; refuse rather than let
  -- ON CONFLICT DO NOTHING silently retain it.
  SELECT name INTO ledger_name
  FROM public.workbench_schema_migrations WHERE version = 8;
  IF FOUND AND ledger_name <> '0008_event_identity_check' THEN
    RAISE EXCEPTION
      'workbench_schema_migrations version 8 recorded as %, expected 0008_event_identity_check',
      ledger_name;
  END IF;
  -- Definition identity (R581C-2): name+relation alone would let
  -- a weaker same-named CHECK (e.g. CHECK (true)) on the outbox
  -- suppress the canonical predicate while version 8 records.
  SELECT pg_get_constraintdef(oid) INTO existing_def
  FROM pg_constraint
  WHERE conname = 'workbench_notification_outbox_event_id_check'
    AND conrelid = 'public.workbench_notification_outbox'::regclass
    AND contype = 'c' AND convalidated;
  IF existing_def IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'workbench_notification_outbox_event_id_check'
        AND conrelid = 'public.workbench_notification_outbox'::regclass
    ) THEN
      RAISE EXCEPTION
        'workbench_notification_outbox_event_id_check exists but is not a validated CHECK';
    END IF;
    ALTER TABLE public.workbench_notification_outbox
      ADD CONSTRAINT workbench_notification_outbox_event_id_check
      CHECK (event_id IS NULL OR event_id ~
        '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$');
  ELSIF existing_def <> expected_def THEN
    RAISE EXCEPTION
      'workbench_notification_outbox_event_id_check definition mismatch: %',
      existing_def;
  END IF;
END $$;

INSERT INTO public.workbench_schema_migrations (version, name)
VALUES (8, '0008_event_identity_check')
ON CONFLICT (version) DO NOTHING;
