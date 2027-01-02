-- Migration 0009_reset_issuance_order (auth schema version 9)
-- WB108 successor on frozen gritgrid-workbench #107 per GPT
-- 8305361980 P2. DRAFT CODE ONLY: applying this migration is a
-- separate owner-approved operation; no production migration is
-- authorised by this PR.
--
-- Durable issuance-order discriminator for password resets:
-- created_at/expires_at can collide identically (same transaction
-- timestamp + fixed TTL), so timestamps cannot order a failed
-- reset against an identical sibling. issuance_seq is a monotonic
-- identity allocated at insert; the reset fallback kill orders by
-- it alone (older seq killed, newer seq preserved).
--
-- Legacy rows have no knowable issuance order, so every unused
-- pre-0009 reset is invalidated fail-closed here (users re-request
-- a link), exactly as 0002 did for unknown purpose. Their
-- backfilled seq values are never used to claim an ordering.
--
-- Schema-pinned to public like 0008; ledger identity checked.
DO $$
DECLARE
  ledger_name TEXT;
BEGIN
  SELECT name INTO ledger_name
  FROM public.workbench_schema_migrations WHERE version = 9;
  IF FOUND AND ledger_name <> '0009_reset_issuance_order' THEN
    RAISE EXCEPTION
      'workbench_schema_migrations version 9 recorded as %, expected 0009_reset_issuance_order',
      ledger_name;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'workbench_password_resets'
      AND column_name = 'issuance_seq'
  ) THEN
    ALTER TABLE public.workbench_password_resets
      ADD COLUMN issuance_seq BIGINT GENERATED ALWAYS AS IDENTITY;
    UPDATE public.workbench_password_resets
    SET used_at = NOW() WHERE used_at IS NULL;
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS workbench_password_resets_issuance_seq_idx
  ON public.workbench_password_resets (issuance_seq);
INSERT INTO public.workbench_schema_migrations (version, name)
VALUES (9, '0009_reset_issuance_order')
ON CONFLICT (version) DO NOTHING;
