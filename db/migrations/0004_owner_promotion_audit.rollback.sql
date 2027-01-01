-- Rollback 0004 -> v3. WARNING: this drops the durable owner audit
-- and any live owner-change requests. Only via explicit operator
-- decision with a backup; never run automatically.
DROP TRIGGER IF EXISTS workbench_owner_audit_no_update ON workbench_owner_audit;
DROP FUNCTION IF EXISTS workbench_owner_audit_append_only();
DROP TABLE IF EXISTS workbench_owner_audit;
DROP TABLE IF EXISTS workbench_owner_change_requests;
DELETE FROM workbench_schema_migrations WHERE version = 4;
