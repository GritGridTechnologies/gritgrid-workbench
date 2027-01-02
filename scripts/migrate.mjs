import { neon } from "@neondatabase/serverless"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import {
  AUTH_SCHEMA_MIGRATION,
  AUTH_SCHEMA_MIGRATIONS,
  EXPECTED_AUTH_SCHEMA_VERSION,
  checksumLedgerStatement,
  evaluateAuthSchema,
  migrationLedgerError,
  readAuthSchemaState,
  splitSqlStatements,
} from "./migration-lib.mjs"

/**
 * Explicit auth-schema migration runner — the ONLY supported way to
 * create or upgrade the Workbench auth tables.
 *
 *   npm run db:migrate          preflight, then apply pending migrations
 *   npm run db:migrate:check    verify only; no writes of any kind
 *   npm run db:migrate:rollback destructive; guarded, see below
 *
 * Migrations are the ordered, versioned files listed in
 * db/auth-schema.json (0001_auth_schema, 0002_password_reset_purpose, ...).
 * Pending migrations apply in version order, each in its own
 * transaction (DDL + version row + checksum commit or roll back
 * together), so a fresh database converges through every version and
 * an existing database only runs what it is missing. Applied
 * migration files must never be edited: checksum drift refuses.
 *
 * Env: DATABASE_URL (value never printed or logged).
 *
 * The application and seed scripts never run DDL; they verify the
 * version recorded by this runner and fail closed until it matches
 * db/auth-schema.json. Full procedure (backup, deploy order,
 * rollback/mitigation): docs/auth-schema-migration.md.
 */
const mode = process.argv[2] ?? "apply"
if (!["apply", "--check", "--rollback"].includes(mode)) {
  console.error("Usage: node scripts/migrate.mjs [--check | --rollback]")
  process.exit(2)
}

const databaseUrl = process.env.DATABASE_URL?.trim()
if (!databaseUrl) {
  console.error("Set DATABASE_URL before running the migration. Its value is never printed.")
  process.exit(1)
}
const sql = neon(databaseUrl)

const migrations = AUTH_SCHEMA_MIGRATIONS.map(({ version, name }) => {
  const text = readFileSync(new URL(`../db/migrations/${name}.sql`, import.meta.url), "utf8")
  return { version, name, text, checksum: createHash("sha256").update(text).digest("hex") }
})

function reportState(state) {
  console.log(
    `Auth schema: expected version ${EXPECTED_AUTH_SCHEMA_VERSION} ` +
      `(${AUTH_SCHEMA_MIGRATION}), applied ` +
      `${state.appliedVersion === null ? "none" : state.appliedVersion}` +
      `${state.missingObjects.length ? `, missing: ${state.missingObjects.join(", ")}` : ""}.`,
  )
}

/**
 * R581-1146-3 apply gate: refuse before any DDL unless the ledger
 * is contiguous, single-row per version, name-exact, checksum-
 * consistent with the files, and contains no version this
 * checkout does not know.
 */
function ledgerRefusal(state, forApply) {
  return migrationLedgerError(state.ledgerRows ?? [], {
    checksums: new Map(migrations.map((m) => [m.version, m.checksum])),
    forApply,
  })
}

function refuseLedger(error) {
  console.error(
    `Migration ledger invalid: ${error}. No changes were made. ` +
      `Resolve the ledger manually (docs/auth-schema-migration.md); ` +
      `applied migration files must never be edited.`,
  )
  process.exit(1)
}

/**
 * Preflight data checks that must pass before migration 0001's DDL:
 * duplicate case-insensitive emails would break the unique index, and
 * status values outside the widened set would break the constraint.
 * Read-only; aborts before a single statement runs.
 */
async function preflight(state) {
  if (!state.tables.has("workbench_users")) {
    console.log("Preflight: workbench_users does not exist yet (fresh database).")
    return true
  }
  const dupes = await sql`
    SELECT LOWER(email) AS email, COUNT(*)::int AS n FROM public.workbench_users
    GROUP BY LOWER(email) HAVING COUNT(*) > 1 LIMIT 20`
  if (dupes.length > 0) {
    console.error(
      `Preflight FAILED: ${dupes.length} duplicate case-insensitive email ` +
        `group(s) would violate the unique index. Resolve duplicates ` +
        `manually (no accounts are merged or deleted automatically), ` +
        `then re-run. No changes were made.`,
    )
    return false
  }
  const badStatus = await sql`
    SELECT DISTINCT status FROM public.workbench_users
    WHERE status NOT IN ('Active', 'Disabled', 'Pending', 'Rejected')`
  if (badStatus.length > 0) {
    console.error(
      `Preflight FAILED: unexpected account status value(s): ` +
        `${badStatus.map((r) => r.status).join(", ")}. Correct them ` +
        `manually, then re-run. No changes were made.`,
    )
    return false
  }
  console.log("Preflight: no duplicate emails, no unexpected status values.")
  if (state.tables.has("workbench_password_resets")) {
    const outstanding = await sql`
      SELECT COUNT(*)::int AS n FROM public.workbench_password_resets
      WHERE used_at IS NULL AND expires_at > NOW()`
    if (outstanding[0].n > 0) {
      console.log(
        `Preflight: ${outstanding[0].n} outstanding password-reset ` +
          `token(s) predate the purpose discriminator (migration ` +
          `0002) and will be invalidated by it; affected users sign ` +
          `in again (forced change) or re-request a reset link.`,
      )
    }
  }
  return true
}

async function applyMigration(migration) {
  const statements = splitSqlStatements(migration.text)
  // One transaction per migration: DDL + version row + checksum commit
  // or roll back together, so the ledger can never claim an unapplied
  // schema and a failure mid-sequence leaves a clean earlier version.
  await sql.transaction([
    // R585-2: pin the whole migration transaction to public so
    // unqualified objects in 0001-0007 and the checksum ledger
    // write cannot be redirected by a hostile search_path.
    sql.query("SET LOCAL search_path TO public"),
    ...statements.map((statement) => sql.query(statement)),
    // R581-1146-3: exactly-one-row checksum write; raises (rolling
    // back DDL too) if the ledger row is missing or duplicated.
    sql.query(checksumLedgerStatement(migration)),
  ])
  console.log(`Migration ${migration.name} applied (version ${migration.version}).`)
}

async function apply() {
  const before = await readAuthSchemaState(sql)
  reportState(before)
  const ledgerError = ledgerRefusal(before, true)
  if (ledgerError) refuseLedger(ledgerError)
  const pending = migrations.filter((m) => !before.appliedMigrations.has(m.version))
  if (pending.length === 0) {
    if (before.missingObjects.length === 0) {
      const unrecorded = migrations.filter((m) => !before.appliedMigrations.get(m.version))
      console.log(
        unrecorded.length === 0
          ? "Already applied and checksum-verified. Nothing to do."
          : "Already applied (checksum not recorded for " +
              `${unrecorded.map((m) => m.name).join(", ")} — applied manually?). ` +
              "Required objects verified present. Nothing to do.",
      )
      return
    }
    console.log("Versions recorded but objects are missing; re-applying the idempotent migrations to repair.")
    if (!(await preflight(before))) process.exit(1)
    for (const migration of migrations) await applyMigration(migration)
  } else {
    if (!(await preflight(before))) process.exit(1)
    for (const migration of pending) await applyMigration(migration)
  }
  const after = await readAuthSchemaState(sql)
  reportState(after)
  const verdict = evaluateAuthSchema(after)
  if (!verdict.ok) {
    console.error(`Post-migration verification FAILED: ${verdict.error}`)
    process.exit(1)
  }
  console.log(`Auth schema migrated and verified (version ${EXPECTED_AUTH_SCHEMA_VERSION}).`)
}

async function check() {
  const state = await readAuthSchemaState(sql)
  reportState(state)
  const ledgerError = ledgerRefusal(state, false)
  if (ledgerError) refuseLedger(ledgerError)
  const verdict = evaluateAuthSchema(state)
  if (!verdict.ok) {
    console.error(verdict.error)
    process.exit(1)
  }
  console.log("Auth schema verified. No changes were made.")
}

async function rollback() {
  // Preferred mitigation is code rollback (migrations are additive and
  // backward compatible). This path rolls back only the latest
  // migration in the manifest, one version at a time, and destroys
  // transient auth data, so it needs an explicit, migration-specific
  // confirmation. To roll back further, use a checkout whose manifest
  // expects that older version.
  const latest = migrations[migrations.length - 1]
  if (process.env.WORKBENCH_MIGRATION_ROLLBACK_CONFIRM !== latest.name) {
    console.error(
      `Refusing rollback. Prefer rolling back the application deploy ` +
        `and leaving the additive schema in place. If the schema must ` +
        `go, take a backup first (docs/auth-schema-migration.md), then ` +
        `re-run with WORKBENCH_MIGRATION_ROLLBACK_CONFIRM=${latest.name}.`,
    )
    process.exit(1)
  }
  const before = await readAuthSchemaState(sql)
  reportState(before)
  const ledgerError = ledgerRefusal(before, false)
  if (ledgerError) refuseLedger(ledgerError)
  if (!before.appliedMigrations.has(latest.version)) {
    console.error(`Nothing to roll back: ${latest.name} is not recorded as applied.`)
    process.exit(1)
  }
  if (before.appliedVersion > latest.version) {
    console.error(
      `Refusing rollback: a newer schema version (${before.appliedVersion}) ` +
        `is applied than this checkout knows (${latest.version}). ` +
        `Roll back from a checkout matching the applied version.`,
    )
    process.exit(1)
  }
  if (latest.name === "0001_auth_schema") {
    const blockers = await sql`
      SELECT
        COUNT(*) FILTER (WHERE status IN ('Pending', 'Rejected'))::int AS pending_or_rejected,
        COUNT(*) FILTER (WHERE must_change_password)::int AS must_change
      FROM public.workbench_users`
    if (blockers[0].pending_or_rejected > 0 || blockers[0].must_change > 0) {
      console.error(
        `Refusing rollback: ${blockers[0].pending_or_rejected} Pending/Rejected ` +
          `and ${blockers[0].must_change} must-change-password account(s) ` +
          `would be stranded by reverting the status constraint / dropping ` +
          `must_change_password. Resolve those accounts first. No changes were made.`,
      )
      process.exit(1)
    }
  }
  const rollbackText = readFileSync(
    new URL(`../db/migrations/${latest.name}.rollback.sql`, import.meta.url),
    "utf8",
  )
  await sql.transaction([
    sql.query("SET LOCAL search_path TO public"),
    ...splitSqlStatements(rollbackText).map((statement) => sql.query(statement)),
  ])
  const after = await readAuthSchemaState(sql)
  reportState(after)
  console.log(
    `Rollback of ${latest.name} complete. Users and sessions were ` +
      `preserved. The current application build will now fail closed ` +
      `until the migration is re-applied or the code is rolled back too.`,
  )
}

if (mode === "--check") await check()
else if (mode === "--rollback") await rollback()
else await apply()
