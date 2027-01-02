import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")

// GPT 8299464430 P3: migration 0008's pg_constraint existence
// check must be relation-scoped. PostgreSQL permits the same
// constraint name on different tables/schemas; a conname-only
// lookup lets an unrelated same-named constraint make 0008 skip
// adding the CHECK to workbench_notification_outbox while still
// recording version 8.
test("migration 0008 guard is relation-scoped: same-named constraint elsewhere does not skip outbox CHECK", async () => {
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  try {
    for (const m of ["0001_auth_schema", "0002_password_reset_purpose",
      "0003_signup_email_verification", "0004_owner_promotion_audit",
      "0005_decision_audit_outbox", "0006_outbox_stepup_audit",
      "0007_outbox_event_identity"])
      await db.exec(read(`db/migrations/${m}.sql`))
    // Unrelated table carrying the exact constraint name 0008 uses.
    await db.exec(`CREATE TABLE unrelated_guard_probe (
      id TEXT PRIMARY KEY,
      CONSTRAINT workbench_notification_outbox_event_id_check CHECK (id <> '')
    )`)
    // Also a same-named constraint in another schema, if supported.
    await db.exec(`CREATE SCHEMA IF NOT EXISTS guard_probe_schema;
      CREATE TABLE guard_probe_schema.unrelated_guard_probe (
        id TEXT PRIMARY KEY,
        CONSTRAINT workbench_notification_outbox_event_id_check CHECK (id <> '')
      )`)
    await db.exec(read("db/migrations/0008_event_identity_check.sql"))
    const onOutbox = await db.query(
      `SELECT 1 FROM pg_constraint
       WHERE conname = 'workbench_notification_outbox_event_id_check'
         AND conrelid = 'workbench_notification_outbox'::regclass`)
    assert.equal(onOutbox.rows.length, 1,
      "CHECK added to workbench_notification_outbox despite same-named constraints elsewhere")
    // Behavioural proof: malformed event_id rejected, canonical/NULL ok.
    await assert.rejects(db.query(
      `INSERT INTO workbench_notification_outbox
       (id,kind,recipient,subject,body,event_id)
       VALUES ('OB-guard-bad','owner-change','o@example.test','s','b','EV-A')`))
    await db.query(
      `INSERT INTO workbench_notification_outbox
       (id,kind,recipient,subject,body,event_id)
       VALUES ('OB-guard-ok','owner-change','o@example.test','s','b',
               '66666666-6666-4666-8666-666666666666')`)
    await db.query(
      `INSERT INTO workbench_notification_outbox
       (id,kind,recipient,subject,body,event_id)
       VALUES ('OB-guard-null','owner-change','o@example.test','s','b',NULL)`)
    // Unrelated same-named constraints survive untouched.
    const unrelated = await db.query(
      `SELECT count(*)::int AS n FROM pg_constraint
       WHERE conname = 'workbench_notification_outbox_event_id_check'`)
    assert.equal((unrelated.rows[0] as any).n, 3)
    // Idempotent: re-running 0008 neither errors nor duplicates.
    await db.exec(read("db/migrations/0008_event_identity_check.sql"))
    const again = await db.query(
      `SELECT count(*)::int AS n FROM pg_constraint
       WHERE conname = 'workbench_notification_outbox_event_id_check'
         AND conrelid = 'workbench_notification_outbox'::regclass`)
    assert.equal((again.rows[0] as any).n, 1)
    const version = await db.query(
      "SELECT count(*)::int AS n FROM workbench_schema_migrations WHERE version = 8")
    assert.equal((version.rows[0] as any).n, 1)
  } finally { await db.close() }
})
