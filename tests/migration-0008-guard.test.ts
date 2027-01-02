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

async function migratedDb(upto0008 = false) {
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  const names = ["0001_auth_schema", "0002_password_reset_purpose",
    "0003_signup_email_verification", "0004_owner_promotion_audit",
    "0005_decision_audit_outbox", "0006_outbox_stepup_audit",
    "0007_outbox_event_identity"]
  if (upto0008) names.push("0008_event_identity_check", "0009_reset_issuance_order")
  for (const m of names) await db.exec(read(`db/migrations/${m}.sql`))
  return db
}

// R581C-2: weaker same-named constraint ON the outbox must fail 0008,
// and a wrong-name version-8 ledger row must not be silently kept.
test("migration 0008 rejects weaker on-outbox constraint and wrong-name ledger", async () => {
  const db = await migratedDb()
  try {
    await db.exec(`ALTER TABLE workbench_notification_outbox
      ADD CONSTRAINT workbench_notification_outbox_event_id_check CHECK (true)`)
    await assert.rejects(db.exec(read("db/migrations/0008_event_identity_check.sql")),
      "weaker definition fails migration")
    const v = await db.query(
      "SELECT count(*)::int AS n FROM workbench_schema_migrations WHERE version = 8")
    assert.equal((v.rows[0] as any).n, 0, "version 8 not recorded on mismatch")
  } finally { await db.close() }
  const db2 = await migratedDb()
  try {
    await db2.query(
      "INSERT INTO workbench_schema_migrations (version, name) VALUES (8, 'bogus')")
    await assert.rejects(db2.exec(read("db/migrations/0008_event_identity_check.sql")),
      "wrong-name ledger fails migration")
  } finally { await db2.close() }
})

// R581C-3: hostile search_path shadow schema must not be migrated;
// the intended public relation is.
test("migration 0008 pins public schema under shadow search_path", async () => {
  const db = await migratedDb()
  try {
    await db.exec(`CREATE SCHEMA shadow;
      CREATE TABLE shadow.workbench_notification_outbox (id TEXT, event_id TEXT);
      INSERT INTO shadow.workbench_notification_outbox VALUES ('s1', 'EV-BAD');
      CREATE TABLE shadow.workbench_schema_migrations
        (version INT PRIMARY KEY, name TEXT NOT NULL);
      SET search_path = shadow, public;`)
    await db.exec(read("db/migrations/0008_event_identity_check.sql"))
    const shadowRow = await db.query(
      "SELECT event_id FROM shadow.workbench_notification_outbox WHERE id='s1'")
    assert.equal((shadowRow.rows[0] as any).event_id, "EV-BAD",
      "shadow relation untouched")
    const shadowLedger = await db.query(
      "SELECT count(*)::int AS n FROM shadow.workbench_schema_migrations")
    assert.equal((shadowLedger.rows[0] as any).n, 0, "shadow ledger untouched")
    const pub = await db.query(
      `SELECT count(*)::int AS n FROM pg_constraint
       WHERE conname='workbench_notification_outbox_event_id_check'
         AND conrelid='public.workbench_notification_outbox'::regclass`)
    assert.equal((pub.rows[0] as any).n, 1, "public outbox constrained")
    await db.exec("SET search_path = public;")
    await assert.rejects(db.query(
      `INSERT INTO public.workbench_notification_outbox
       (id,kind,recipient,subject,body,event_id)
       VALUES ('OB-shadow','owner-change','o@example.test','s','b','EV-A')`))
  } finally { await db.close() }
})

// R581B-1: rollback verifies definition + ledger identity, refuses
// mismatch, and only then drops/deletes.
test("migration 0008 rollback identity-checked", async () => {
  const db = await migratedDb(true)
  try {
    await db.exec(read("db/migrations/0008_event_identity_check.rollback.sql"))
    const c = await db.query(
      `SELECT count(*)::int AS n FROM pg_constraint
       WHERE conname='workbench_notification_outbox_event_id_check'
         AND conrelid='public.workbench_notification_outbox'::regclass`)
    assert.equal((c.rows[0] as any).n, 0)
    const v = await db.query(
      "SELECT count(*)::int AS n FROM workbench_schema_migrations WHERE version=8")
    assert.equal((v.rows[0] as any).n, 0)
  } finally { await db.close() }
  const db2 = await migratedDb()
  try {
    await db2.exec(`ALTER TABLE workbench_notification_outbox
      ADD CONSTRAINT workbench_notification_outbox_event_id_check CHECK (true)`)
    await db2.query(
      "INSERT INTO workbench_schema_migrations (version, name) VALUES (8, '0008_event_identity_check')")
    await assert.rejects(
      db2.exec(read("db/migrations/0008_event_identity_check.rollback.sql")),
      "rollback refuses weaker definition")
    const c = await db2.query(
      `SELECT count(*)::int AS n FROM pg_constraint
       WHERE conname='workbench_notification_outbox_event_id_check'`)
    assert.equal((c.rows[0] as any).n, 1, "constraint retained on refusal")
  } finally { await db2.close() }
})

// GPT 8300019687 P3: rollback with a wrong-name version-8 ledger
// row and an otherwise canonical constraint must refuse, leaving
// both constraint and ledger untouched.
test("migration 0008 rollback refuses wrong-name ledger, canonical constraint retained", async () => {
  const db = await migratedDb(true)
  try {
    await db.query(
      "UPDATE public.workbench_schema_migrations SET name='bogus' WHERE version=8")
    await assert.rejects(
      db.exec(read("db/migrations/0008_event_identity_check.rollback.sql")),
      "rollback refuses wrong-name ledger")
    const c = await db.query(
      `SELECT count(*)::int AS n FROM pg_constraint
       WHERE conname='workbench_notification_outbox_event_id_check'
         AND conrelid='public.workbench_notification_outbox'::regclass`)
    assert.equal((c.rows[0] as any).n, 1, "constraint retained on refusal")
    const v = await db.query(
      "SELECT name FROM public.workbench_schema_migrations WHERE version=8")
    assert.equal(v.rows.length, 1, "ledger row retained on refusal")
    assert.equal((v.rows[0] as any).name, "bogus")
  } finally { await db.close() }
})

// Astra R585-2: schema-state reads through the runner library must
// pin public, so a hostile search_path shadow cannot redirect the
// ledger/state view away from the migrated public schema.
test("R585-2 readAuthSchemaState pins public under shadow search_path", async () => {
  // @ts-expect-error plain-JS helpers shared with the operator scripts
  const { readAuthSchemaState } = await import("../scripts/migration-lib.mjs")
  const db = await migratedDb(true)
  try {
    await db.exec(`CREATE SCHEMA shadow;
      CREATE TABLE shadow.workbench_schema_migrations
        (version INT PRIMARY KEY, name TEXT NOT NULL, checksum TEXT);
      INSERT INTO shadow.workbench_schema_migrations VALUES (99, 'shadow', 'x');
      SET search_path = shadow, public;`)
    // Neon-style tagged-template adapter over PGlite.
    const sql = async (strings: any, ...values: any[]) => {
      let text = strings[0]
      values.forEach((_: any, i: number) => { text += `$${i + 1}` + strings[i + 1] })
      const r = await db.query(text, values)
      return r.rows
    }
    const state = await readAuthSchemaState(sql)
    assert.equal(state.appliedVersion, 9,
      "public ledger read, not shadow version 99")
    assert.ok(state.tables.has("workbench_notification_outbox"),
      "public tables visible under shadow search_path")
    assert.deepEqual(state.missingObjects, [])
  } finally { await db.close() }
})

// Astra R581-1146-3 (P4, migration-apply gate): the apply() ledger
// must be contiguous, single-row per version, name-exact and
// checksum-consistent before any DDL, and the checksum write must
// affect exactly one ledger row inside the migration transaction.
test("R581-1146-3 migration ledger contiguity/name/duplicate/checksum guards", async () => {
  // @ts-expect-error plain-JS helpers shared with the operator scripts
  const lib = await import("../scripts/migration-lib.mjs")
  const rows = (spec: Array<[number, string, string | null]>) =>
    spec.map(([version, name, checksum]) => ({ version, name, checksum }))
  const good = rows(lib.AUTH_SCHEMA_MIGRATIONS.map(
    (m: any) => [m.version, m.name, "a".repeat(64)]))
  assert.equal(lib.migrationLedgerError(good), null)
  assert.equal(lib.migrationLedgerError(good.slice(0, 3)), null,
    "contiguous prefix is a legitimate partial apply")
  assert.equal(lib.migrationLedgerError([]), null, "fresh database")
  // Gap: version 8 recorded without 1..7 (or a hole mid-chain).
  assert.match(lib.migrationLedgerError([good[7]]), /contiguous|gap|missing/i)
  assert.match(lib.migrationLedgerError(
    [...good.slice(0, 3), good[4]]), /contiguous|gap|missing/i)
  // Duplicate row for one version (row-count).
  assert.match(lib.migrationLedgerError(
    [...good.slice(0, 2), good[1]]), /duplicate|row/i)
  // Wrong name for a known version; non-integer version.
  assert.match(lib.migrationLedgerError(
    rows([[1, "bogus", null]])), /name/i)
  assert.match(lib.migrationLedgerError(
    [{ version: "x", name: "0001_auth_schema", checksum: null }]),
    /version/i)
  // Exact-type: numeric strings / booleans are not coerced (GPT #96).
  for (const bad of ["1", true, 1.5, Number.NaN, null, undefined])
    assert.match(lib.migrationLedgerError(
      [{ version: bad, name: "0001_auth_schema", checksum: null }]),
      /version/i, `version ${String(bad)} must refuse`)
  // Checksum mismatch against the file checksum refuses; a missing
  // (legacy/manual) checksum is tolerated, a present wrong one is not.
  const checksums = new Map(lib.AUTH_SCHEMA_MIGRATIONS.map(
    (m: any) => [m.version, "b".repeat(64)]))
  assert.match(lib.migrationLedgerError(good, { checksums }), /checksum/i)
  assert.equal(lib.migrationLedgerError(
    rows([[1, "0001_auth_schema", null]]), { checksums }), null)
  // Unknown/future version: structural read tolerates a contiguous
  // newer ledger, but apply from this checkout must refuse it.
  const future = [...good, { version: 10, name: "0010_future", checksum: null }]
  assert.equal(lib.migrationLedgerError(future), null)
  assert.match(lib.migrationLedgerError(future, { forApply: true }),
    /unknown|newer|future/i)
})

test("R581-1146-3 readAuthSchemaState surfaces ledger error; checksum write is exactly-one-row", async () => {
  // @ts-expect-error plain-JS helpers shared with the operator scripts
  const lib = await import("../scripts/migration-lib.mjs")
  const db = await migratedDb(true)
  try {
    const sql = async (strings: any, ...values: any[]) => {
      let text = strings[0]
      values.forEach((_: any, i: number) => { text += `$${i + 1}` + strings[i + 1] })
      return (await db.query(text, values)).rows
    }
    let state = await lib.readAuthSchemaState(sql)
    assert.equal(state.ledgerError, null)
    assert.equal(state.ledgerRows.length, 9)
    // Hole in the ledger: state must fail closed, not read as v8 ok.
    await db.query("DELETE FROM public.workbench_schema_migrations WHERE version=5")
    state = await lib.readAuthSchemaState(sql)
    assert.match(state.ledgerError, /contiguous|gap|missing/i)
    assert.equal(lib.evaluateAuthSchema(state).ok, false)
    await db.query(
      "INSERT INTO public.workbench_schema_migrations (version,name) VALUES (5,'0005_decision_audit_outbox')")
    // Checksum write: exactly one matching row updates; a missing
    // row or duplicate rows raise inside the transaction (rollback).
    const stmt = lib.checksumLedgerStatement(
      { version: 5, name: "0005_decision_audit_outbox", checksum: "c".repeat(64) })
    await db.query(stmt)
    const written = await db.query(
      "SELECT checksum FROM public.workbench_schema_migrations WHERE version=5")
    assert.equal((written.rows[0] as any).checksum, "c".repeat(64))
    await assert.rejects(db.query(lib.checksumLedgerStatement(
      { version: 42, name: "0042_nope", checksum: "c".repeat(64) })))
    assert.throws(() => lib.checksumLedgerStatement(
      { version: 5, name: "0005_decision_audit_outbox", checksum: "not-hex" }))
  } finally { await db.close() }
})
