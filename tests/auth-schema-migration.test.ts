import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  EXPECTED_AUTH_SCHEMA_VERSION,
  evaluateAuthSchema,
  missingAuthObjects,
} from "../lib/auth-schema.ts"
// @ts-expect-error plain-JS helpers shared with the operator scripts
import { evaluateAuthSchema as evaluateForScripts, splitSqlStatements } from "../scripts/migration-lib.mjs"

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")
const manifest = JSON.parse(read("db/auth-schema.json"))
const migration = read("db/migrations/0001_auth_schema.sql")

test("manifest is the single version source for app and scripts", () => {
  assert.equal(EXPECTED_AUTH_SCHEMA_VERSION, manifest.version)
  assert.equal(manifest.migration, "0001_auth_schema")
  // The migration records exactly the manifest version.
  assert.match(
    migration,
    new RegExp(`INSERT INTO workbench_schema_migrations \\(version, name\\)\\s*VALUES \\(${manifest.version}, '0001_auth_schema'\\)`),
  )
})

test("canonical migration defines every required table and column", () => {
  for (const table of manifest.requiredTables) {
    assert.match(migration, new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(`), table)
  }
  for (const columns of Object.values(manifest.requiredColumns) as string[][]) {
    for (const column of columns) assert.match(migration, new RegExp(`\\b${column}\\b`), column)
  }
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
  ]) assert.match(migration, new RegExp(`CREATE INDEX IF NOT EXISTS ${idx}`), idx)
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

test("seed and create-owner refuse until the schema version is present", () => {
  for (const rel of ["scripts/seed-owners.mjs", "scripts/create-owner.mjs"]) {
    assert.match(read(rel), /requireMigratedSchema\(sql,/, rel)
  }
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
