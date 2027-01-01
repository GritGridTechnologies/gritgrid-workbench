-- Migration 0004_owner_promotion_audit (auth schema version 4)
-- Option C equal-owner governance (owner-confirmed 2027-01-01: both
-- owners have the same permission; GPT ratification G-Q2-1..9 still
-- owed, this draft does not claim it). DRAFT CODE ONLY in the PR:
-- applying this migration is a separate owner-approved operation.
--
-- Adds, additively:
--   * workbench_owner_change_requests: two-phase owner promotion /
--     demotion requests (initiate -> 24h cooling-off -> execute;
--     demotion additionally requires the other owner's countersign).
--   * workbench_owner_audit: append-only durable audit, written in
--     the same statement/transaction as each transition. UPDATE and
--     DELETE are rejected by trigger. Retention: indefinite (no
--     purge path in code); query is OWNER-only and bounded in
--     lib/auth-server.ts.
-- No existing rows are changed. Cap of 2 Active OWNERs is enforced
-- in the transition statements (advisory-lock serialised), not by a
-- table constraint, so pre-existing data can never make this
-- migration fail; if more than 2 owners somehow exist, promotion
-- fails closed until demotions bring the count under the cap.
CREATE TABLE IF NOT EXISTS workbench_owner_change_requests (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('promote', 'demote')),
  initiator_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  countersigner_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'countersigned', 'executed', 'rejected', 'expired')),
  not_before TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  executed_at TIMESTAMPTZ,
  CHECK (kind = 'demote' OR initiator_id <> target_id),
  CHECK (expires_at > not_before)
);
-- At most one live request per target account.
CREATE UNIQUE INDEX IF NOT EXISTS workbench_owner_change_live_target_idx
  ON workbench_owner_change_requests (target_id)
  WHERE status IN ('pending', 'countersigned');
CREATE INDEX IF NOT EXISTS workbench_owner_change_status_idx
  ON workbench_owner_change_requests (status, created_at);

CREATE TABLE IF NOT EXISTS workbench_owner_audit (
  id TEXT PRIMARY KEY,
  request_id TEXT,
  actor_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN
    ('promote-initiated', 'promote-executed', 'demote-initiated',
     'demote-countersigned', 'demote-executed', 'request-rejected')),
  from_role TEXT,
  to_role TEXT,
  from_status TEXT,
  to_status TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS workbench_owner_audit_created_idx
  ON workbench_owner_audit (created_at DESC);

CREATE OR REPLACE FUNCTION workbench_owner_audit_append_only()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'workbench_owner_audit is append-only';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS workbench_owner_audit_no_update ON workbench_owner_audit;
CREATE TRIGGER workbench_owner_audit_no_update
  BEFORE UPDATE OR DELETE ON workbench_owner_audit
  FOR EACH ROW EXECUTE FUNCTION workbench_owner_audit_append_only();

INSERT INTO workbench_schema_migrations (version, name)
VALUES (4, '0004_owner_promotion_audit')
ON CONFLICT (version) DO NOTHING;
