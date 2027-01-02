import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import {
  EXPECTED_AUTH_SCHEMA_VERSION,
  evaluateAuthSchema,
  missingAuthObjects,
} from "../lib/auth-schema.ts"
// @ts-expect-error plain-JS helpers shared with the operator scripts
import { evaluateAuthSchema as evaluateForScripts, migrationLedgerError, readAuthSchemaState, splitSqlStatements } from "../scripts/migration-lib.mjs"

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")
const manifest = JSON.parse(read("db/auth-schema.json"))
const migration = read("db/migrations/0001_auth_schema.sql")
const migration0002 = read("db/migrations/0002_password_reset_purpose.sql")
const migration0003 = read("db/migrations/0003_signup_email_verification.sql")
const migration0004 = read("db/migrations/0004_owner_promotion_audit.sql")
const migration0005 = read("db/migrations/0005_decision_audit_outbox.sql")
const migration0006 = read("db/migrations/0006_outbox_stepup_audit.sql")
const migration0007 = read("db/migrations/0007_outbox_event_identity.sql")
const migration0008 = read("db/migrations/0008_event_identity_check.sql")
const migration0009 = read("db/migrations/0009_reset_issuance_order.sql")

test("manifest is the single version source for app and scripts", () => {
  assert.equal(EXPECTED_AUTH_SCHEMA_VERSION, manifest.version)
  assert.equal(manifest.version, 9)
  assert.equal(manifest.migration, "0009_reset_issuance_order")
  assert.deepEqual(manifest.migrations, [
    { version: 1, name: "0001_auth_schema" },
    { version: 2, name: "0002_password_reset_purpose" },
    { version: 3, name: "0003_signup_email_verification" },
    { version: 4, name: "0004_owner_promotion_audit" },
    { version: 5, name: "0005_decision_audit_outbox" },
    { version: 6, name: "0006_outbox_stepup_audit" },
    { version: 7, name: "0007_outbox_event_identity" },
    { version: 8, name: "0008_event_identity_check" },
    { version: 9, name: "0009_reset_issuance_order" },
  ])
  // Each migration records exactly its manifest version.
  assert.match(migration, /VALUES \(1, '0001_auth_schema'\)/)
  assert.match(migration0002, /VALUES \(2, '0002_password_reset_purpose'\)/)
  assert.match(migration0003, /VALUES \(3, '0003_signup_email_verification'\)/)
  assert.match(migration0004, /VALUES \(4, '0004_owner_promotion_audit'\)/)
  assert.match(migration0005, /VALUES \(5, '0005_decision_audit_outbox'\)/)
  assert.match(migration0006, /VALUES \(6, '0006_outbox_stepup_audit'\)/)
  assert.match(migration0007, /VALUES \(7, '0007_outbox_event_identity'\)/)
  assert.match(migration0007, /ADD COLUMN IF NOT EXISTS event_id TEXT/)
  assert.match(migration0008, /VALUES \(8, '0008_event_identity_check'\)/)
  assert.match(migration0008, /workbench_notification_outbox_event_id_check/)
  assert.match(migration0008, /SET event_id = NULL/)
  assert.match(migration0009, /VALUES \(9, '0009_reset_issuance_order'\)/)
  assert.match(migration0009, /issuance_seq BIGINT GENERATED ALWAYS AS IDENTITY/)
  assert.ok(manifest.requiredColumns.workbench_password_resets.includes("issuance_seq"))
  assert.ok(manifest.requiredColumns.workbench_notification_outbox.includes("event_id"))
})

test("canonical migration defines every required table and column", () => {
  const allMigrations = migration + migration0002 + migration0003 + migration0004 + migration0005 + migration0006 + migration0007 + migration0008 + migration0009
  for (const table of manifest.requiredTables) {
    assert.match(allMigrations, new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(`), table)
  }
  for (const columns of Object.values(manifest.requiredColumns) as string[][]) {
    for (const column of columns) assert.match(allMigrations, new RegExp(`\\b${column}\\b`), column)
  }
  // Migration 0002: persisted purpose discriminator (GPT R1).
  assert.match(migration0002, /ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'FORCED_FIRST_LOGIN'/)
  assert.match(migration0002, /CHECK \(purpose IN \('FORCED_FIRST_LOGIN', 'FORGOT_PASSWORD'\)\)/)
  assert.match(migration0002, /UPDATE workbench_password_resets SET used_at = NOW\(\) WHERE used_at IS NULL/)
  assert.match(migration0002, /workbench_password_resets_user_purpose_idx/)
  assert.ok(manifest.requiredColumns.workbench_password_resets.includes("purpose"))
  assert.match(migration0003, /'Unverified'/)
  assert.match(migration0003, /email_verified_at/)
  assert.match(migration0003, /CHECK \(purpose IN \('LOGIN', 'SIGNUP_VERIFY'\)\)/)
  assert.match(migration0003, /UPDATE workbench_login_otps SET consumed_at = NOW\(\) WHERE consumed_at IS NULL/)
  assert.ok(manifest.requiredColumns.workbench_login_otps.includes("purpose"))
  // The pieces the old runtime DDL / partial schema.sql used to improvise:
  assert.match(migration, /must_change_password BOOLEAN NOT NULL DEFAULT FALSE/)
  assert.match(migration, /ADD COLUMN IF NOT EXISTS resends INT NOT NULL DEFAULT 0/)
  assert.match(migration, /workbench_rate_limits/)
  assert.match(migration, /CHECK \(status IN \('Active', 'Disabled', 'Pending', 'Rejected'\)\)/)
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS workbench_users_email_lower_idx/)
  for (const idx of [
    "workbench_sessions_user_idx",
    "workbench_sessions_expiry_idx",
    "workbench_password_resets_user_idx",
    "workbench_approval_tokens_user_idx",
    "workbench_login_otps_user_idx",
  ]) assert.match(allMigrations, new RegExp(`CREATE INDEX IF NOT EXISTS ${idx}`), idx)
})

test("no DDL outside the canonical migration (runtime, seeds, schema.sql)", () => {
  const ddl = /CREATE TABLE|ALTER TABLE|CREATE (UNIQUE )?INDEX|DROP TABLE|DROP CONSTRAINT/
  for (const rel of [
    "lib/auth-server.ts",
    "scripts/seed-owners.mjs",
    "scripts/create-owner.mjs",
    "db/schema.sql",
  ]) {
    assert.doesNotMatch(read(rel), ddl, rel)
  }
  assert.doesNotMatch(read("lib/auth-server.ts"), /ensureAuthSchema/)
  assert.match(read("lib/auth-server.ts"), /verifyAuthSchema/)
  // db/schema.sql is now only a pointer to the canonical path.
  assert.match(read("db/schema.sql"), /db\/migrations\/0001_auth_schema\.sql/)
})

test("seed refuses until schema present; create-owner retired fail-closed", () => {
  assert.match(read("scripts/seed-owners.mjs"), /requireMigratedSchema\(sql,/)
  // #81 successor: create-owner mints nothing at all (mandatory
  // equal-owner pair via seed-owners), so it needs no schema gate.
  const create = read("scripts/create-owner.mjs")
  assert.match(create, /create-owner is retired/)
  assert.doesNotMatch(create, /INSERT INTO workbench_users|neon\(/)
  const lib = read("scripts/migration-lib.mjs")
  assert.match(lib, /process\.exit\(1\)/)
  assert.match(lib, /never creates or alters tables/)
})

test("schema verdict fails closed when unmigrated, older, or incomplete", () => {
  for (const evaluate of [evaluateAuthSchema, evaluateForScripts]) {
    const none = evaluate({ appliedVersion: null, missingObjects: [] })
    assert.equal(none.ok, false)
    assert.match(none.error, /not migrated/)
    assert.match(none.error, /db:migrate/)
    assert.equal(evaluate({ appliedVersion: manifest.version - 1, missingObjects: [] }).ok, false)
    const incomplete = evaluate({
      appliedVersion: manifest.version,
      missingObjects: ["workbench_rate_limits"],
    })
    assert.equal(incomplete.ok, false)
    assert.match(incomplete.error, /workbench_rate_limits/)
    assert.equal(evaluate({ appliedVersion: manifest.version, missingObjects: [] }).ok, true)
    // Newer schema + older code (code rollback) stays allowed.
    assert.equal(evaluate({ appliedVersion: manifest.version + 1, missingObjects: [] }).ok, true)
    // R581-1146-3: a corrupt ledger fails closed in both mirrors.
    const corrupt = evaluate({ appliedVersion: manifest.version,
      missingObjects: [], ledgerError: "migration ledger is not contiguous" })
    assert.equal(corrupt.ok, false)
    assert.match(corrupt.error, /ledger is invalid/)
  }
})

test("missing-object computation covers tables and columns", () => {
  const allTables = new Set<string>(manifest.requiredTables)
  const allColumns = new Set<string>()
  for (const [table, columns] of Object.entries(manifest.requiredColumns) as [string, string[]][]) {
    for (const column of columns) allColumns.add(`${table}.${column}`)
  }
  assert.deepEqual(missingAuthObjects(allTables, allColumns), [])
  allTables.delete("workbench_rate_limits")
  allColumns.delete("workbench_login_otps.resends")
  assert.deepEqual(missingAuthObjects(allTables, allColumns), [
    "workbench_rate_limits",
    "workbench_login_otps.resends",
  ])
})

test("migration runner: preflight, one transaction, checksum, guarded rollback", () => {
  const runner = read("scripts/migrate.mjs")
  assert.match(runner, /sql\.transaction\(/)
  assert.match(runner, /createHash\("sha256"\)/)
  assert.match(runner, /duplicate case-insensitive email/)
  assert.match(runner, /WORKBENCH_MIGRATION_ROLLBACK_CONFIRM/)
  assert.match(runner, /--check/)
  const rollback = read("db/migrations/0001_auth_schema.rollback.sql")
  assert.match(rollback, /DROP TABLE IF EXISTS workbench_rate_limits/)
  assert.match(rollback, /DELETE FROM workbench_schema_migrations WHERE version = 1/)
  // 0002 rollback invalidates outstanding tokens before dropping purpose.
  const rollback0002 = read("db/migrations/0002_password_reset_purpose.rollback.sql")
  assert.match(rollback0002, /UPDATE workbench_password_resets SET used_at = NOW\(\) WHERE used_at IS NULL/)
  assert.match(rollback0002, /DROP COLUMN IF EXISTS purpose/)
  assert.match(rollback0002, /DELETE FROM workbench_schema_migrations WHERE version = 2/)
  assert.match(runner, /outstanding password-reset/)
  // R585-2: runner pinned to public end-to-end (transaction
  // search_path, checksum ledger, preflight/state reads).
  assert.match(runner, /SET LOCAL search_path TO public/)
  assert.match(runner, /checksumLedgerStatement\(migration\)/)
  assert.doesNotMatch(runner, /FROM workbench_|UPDATE workbench_/)
  const lib2 = read("scripts/migration-lib.mjs")
  assert.match(lib2, /table_schema = 'public'/)
  assert.match(lib2, /FROM public\.workbench_schema_migrations/)
  assert.doesNotMatch(lib2, /current_schema\(\)/)
  const server = read("lib/auth-server.ts")
  assert.match(server, /table_schema = 'public'/)
  assert.match(server, /FROM public\.workbench_schema_migrations/)
  // Users/sessions survive a schema rollback.
  assert.doesNotMatch(rollback, /DROP TABLE IF EXISTS workbench_users/)
  assert.doesNotMatch(rollback, /DROP TABLE IF EXISTS workbench_sessions/)
})

test("SQL splitter handles DO blocks, quotes and comments", () => {
  const statements = splitSqlStatements(migration)
  assert.ok(statements.length >= 15, `expected >=15 statements, got ${statements.length}`)
  assert.ok(statements.some((s: string) => s.startsWith("DO $$") && s.includes("workbench_users_status_check")))
  assert.ok(statements.every((s: string) => !s.trimStart().startsWith("--")))
  assert.deepEqual(
    splitSqlStatements("SELECT 'a;''b'; -- comment; here\nSELECT 2;"),
    ["SELECT 'a;''b'", "SELECT 2"],
  )
})

test("disposable Postgres: 0001+0002+0003+0004+0005+0006 apply, purpose constraint, outstanding-token invalidation, 0002 rollback", async () => {
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  try {
    await db.exec(migration)
    await db.query(
      "INSERT INTO workbench_users (id, name, email, password_hash, role, status) VALUES ('USR-1','T','t@example.test','x','EMPLOYEE','Active')",
    )
    // Pre-discriminator outstanding token: purpose unknowable.
    await db.query(
      "INSERT INTO workbench_password_resets (id, user_id, token_hash, expires_at) VALUES ('R-OLD','USR-1','old-hash', NOW() + interval '15 minutes')",
    )
    await db.exec(migration0002)
    const old = await db.query("SELECT purpose, used_at FROM workbench_password_resets WHERE id = 'R-OLD'")
    assert.equal((old.rows[0] as any).purpose, "FORCED_FIRST_LOGIN")
    assert.notEqual((old.rows[0] as any).used_at, null, "outstanding pre-0002 token invalidated, not guessed")
    await db.query(
      "INSERT INTO workbench_password_resets (id, user_id, token_hash, purpose, expires_at) VALUES ('R-F','USR-1','forgot-hash','FORGOT_PASSWORD', NOW() + interval '15 minutes')",
    )
    await assert.rejects(
      db.query(
        "INSERT INTO workbench_password_resets (id, user_id, token_hash, purpose, expires_at) VALUES ('R-BAD','USR-1','bad-hash','BOGUS', NOW() + interval '15 minutes')",
      ),
    )
    await db.exec(migration0003)
    await db.query("INSERT INTO workbench_users (id, name, email, password_hash, role, status) VALUES ('USR-2','U','u@example.test','x','EMPLOYEE','Unverified')")
    await assert.rejects(db.query("INSERT INTO workbench_login_otps (id, user_id, challenge_hash, code_hash, purpose, expires_at) VALUES ('O-BAD','USR-2','h','c','BOGUS', NOW() + interval '10 minutes')"))
    await db.exec(migration0004)
    await db.exec(migration0005)
    await db.exec(migration0006)
    const versions = await db.query("SELECT version FROM workbench_schema_migrations ORDER BY version")
    assert.deepEqual(versions.rows.map((r: any) => r.version), [1, 2, 3, 4, 5, 6])
    await db.exec(read("db/migrations/0006_outbox_stepup_audit.rollback.sql"))
    const after6 = await db.query("SELECT version FROM workbench_schema_migrations ORDER BY version")
    assert.deepEqual(after6.rows.map((r: any) => r.version), [1, 2, 3, 4, 5])
    await db.exec(read("db/migrations/0005_decision_audit_outbox.rollback.sql"))
    const after5 = await db.query("SELECT version FROM workbench_schema_migrations ORDER BY version")
    assert.deepEqual(after5.rows.map((r: any) => r.version), [1, 2, 3, 4])
    await db.exec(read("db/migrations/0004_owner_promotion_audit.rollback.sql"))
    await db.exec(read("db/migrations/0003_signup_email_verification.rollback.sql"))
    const u2 = await db.query("SELECT status FROM workbench_users WHERE id = 'USR-2'")
    assert.equal((u2.rows[0] as any).status, "Rejected", "rollback blocks unverified accounts safely")
    // Rollback 0002: outstanding tokens invalidated, column dropped.
    await db.exec(read("db/migrations/0002_password_reset_purpose.rollback.sql"))
    const cols = await db.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'workbench_password_resets' AND column_name = 'purpose'",
    )
    assert.equal(cols.rows.length, 0)
    const after = await db.query("SELECT used_at FROM workbench_password_resets WHERE id = 'R-F'")
    assert.notEqual((after.rows[0] as any).used_at, null)
  } finally {
    await db.close()
  }
})

test("WB105 repair reapply: 0005 reapply on v8 DB with step-up audit rows does not narrow vocab (proof 8303387823)", async () => {
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  try {
    for (const m of [migration, migration0002, migration0003, migration0004, migration0005, migration0006, migration0007, migration0008, migration0009])
      await db.exec(m)
    await db.query(
      `INSERT INTO workbench_owner_audit (id, actor_id, target_id, action, detail) VALUES
       ('A-SU1','USR-o1','USR-o1','step-up-failed','x'),
       ('A-SU2','USR-o2','USR-o2','step-up-rate-limited','y'),
       ('A-SG','USR-o1','USR-n','signup-approved',NULL)`)
    // Runner repair path (pending=0, missing objects) reapplies all
    // migrations in order; 0005 must not reject rows only 0006 allows.
    await db.exec(migration0005)
    await db.exec(migration0006)
    const rows = await db.query("SELECT action FROM workbench_owner_audit ORDER BY id")
    assert.deepEqual(rows.rows.map((r: any) => r.action),
      ["signup-approved", "step-up-failed", "step-up-rate-limited"])
    await assert.rejects(db.query(
      "INSERT INTO workbench_owner_audit (id, actor_id, target_id, action) VALUES ('A-BAD','a','b','bogus-action')"))
  } finally {
    await db.close()
  }
})

// WB106 (GPT 8303744346): a disposable DB that applied the pre-WB105
// 0005 text records its sha256 in the ledger. The runner must
// checksum-refuse fail-closed against the WB105 file -- before any
// DDL, without editing the ledger -- rather than silently treating
// the changed migration as applied. No forward-repair migration is
// shipped: production has not applied 0004-0008, disposable DBs are
// recreated, and a non-disposable DB found with the old checksum
// stops for a separately reviewed forward repair (see
// docs/auth-schema-migration.md).
const SUPERSEDED_0005_CHECKSUM =
  "4ca70ae81a9d509f9c092b30c0e6879d780bf48b2d900a2e4a7385ecc2466dcb"
test("WB106 disposable DB with superseded 0005 checksum: runner ledger check refuses, ledger untouched", async () => {
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  try {
    const files = [migration, migration0002, migration0003, migration0004,
      migration0005, migration0006, migration0007, migration0008, migration0009]
    for (const m of files) await db.exec(m)
    // Record checksums exactly as the runner does (sha256 of file
    // text), except version 5 carries the superseded pre-WB105
    // checksum, as a DB that applied the earlier 0005 would.
    const fileChecksums = new Map(files.map((text, i) =>
      [i + 1, createHash("sha256").update(text).digest("hex")]))
    assert.notEqual(fileChecksums.get(5), SUPERSEDED_0005_CHECKSUM,
      "WB105 changed 0005, so its checksum must differ from superseded")
    for (const [version, checksum] of fileChecksums)
      await db.query(
        "UPDATE public.workbench_schema_migrations SET checksum = $1 WHERE version = $2",
        [version === 5 ? SUPERSEDED_0005_CHECKSUM : checksum, version])
    // Read state through the runner library, then apply the same
    // checksum gate scripts/migrate.mjs applies before any DDL
    // (ledgerRefusal with forApply, in both apply and --check).
    const sql = async (strings: any, ...values: any[]) => {
      let text = strings[0]
      values.forEach((_: any, i: number) => { text += `$${i + 1}` + strings[i + 1] })
      return (await db.query(text, values)).rows
    }
    const state = await readAuthSchemaState(sql)
    assert.equal(state.appliedVersion, 9)
    assert.deepEqual(state.missingObjects, [])
    for (const forApply of [true, false])
      assert.match(
        migrationLedgerError(state.ledgerRows,
          { checksums: fileChecksums, forApply }),
        /version 5 checksum mismatch/,
        `old 0005 checksum refuses (forApply=${forApply})`)
    // A DB that stopped at the old 0005 (versions 1-5) likewise
    // refuses instead of proceeding to apply 0006-0008 over it.
    assert.match(
      migrationLedgerError(state.ledgerRows.slice(0, 5),
        { checksums: fileChecksums, forApply: true }),
      /version 5 checksum mismatch/)
    // Control: the same ledger with the current 0005 checksum (in
    // memory only) passes, proving the refusal is the superseded
    // checksum specifically, not ledger shape.
    const currentRows = state.ledgerRows.map((r: any) =>
      r.version === 5 ? { ...r, checksum: fileChecksums.get(5) } : r)
    assert.equal(migrationLedgerError(currentRows,
      { checksums: fileChecksums, forApply: true }), null)
    // Refusal edited nothing: ledger still records the superseded
    // checksum, all 9 rows, and the final (0006) audit vocabulary
    // still governs existing/new rows.
    const ledger = await db.query(
      "SELECT version, checksum FROM public.workbench_schema_migrations ORDER BY version")
    assert.equal(ledger.rows.length, 9)
    assert.equal((ledger.rows[4] as any).checksum, SUPERSEDED_0005_CHECKSUM)
    await db.query(
      "INSERT INTO workbench_owner_audit (id, actor_id, target_id, action) VALUES ('A-SU','o1','o1','step-up-failed')")
    await assert.rejects(db.query(
      "INSERT INTO workbench_owner_audit (id, actor_id, target_id, action) VALUES ('A-BAD2','a','b','bogus-action')"))
  } finally {
    await db.close()
  }
})
