-- Rollback 0009 -> v8. WARNING: drops the issuance-order
-- discriminator; resets invalidated by 0009 are NOT restored.
-- Only via explicit operator decision with a backup; never
-- automatic. Identity-checked and schema-pinned like 0008.
DO $$
DECLARE
  ledger_name TEXT;
BEGIN
  SELECT name INTO ledger_name
  FROM public.workbench_schema_migrations WHERE version = 9;
  IF NOT FOUND OR ledger_name <> '0009_reset_issuance_order' THEN
    RAISE EXCEPTION
      'rollback 0009 refused: version 9 ledger is %, expected 0009_reset_issuance_order',
      COALESCE(ledger_name, '<absent>');
  END IF;
  DROP INDEX IF EXISTS public.workbench_password_resets_issuance_seq_idx;
  ALTER TABLE public.workbench_password_resets
    DROP COLUMN IF EXISTS issuance_seq;
  DELETE FROM public.workbench_schema_migrations
  WHERE version = 9 AND name = '0009_reset_issuance_order';
END $$;
