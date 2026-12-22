import { neon } from "@neondatabase/serverless"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import {
  AUTH_SCHEMA_MIGRATION,
  EXPECTED_AUTH_SCHEMA_VERSION,
  evaluateAuthSchema,
  readAuthSchemaState,
  splitSqlStatements,
} from "./migration-lib.mjs"

/**
 * Explicit auth-schema migration runner — the ONLY supported way to
 * create or upgrade the Workbench auth tables.
 *
 *   npm run db:migrate          preflight, then apply (one transaction)
 *   npm run db:migrate:check    verify only; no writes of any kind
 *   npm run db:migrate:rollback destructive; guarded, see below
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

const migrationUrl = new URL(
  `../db/migrations/${AUTH_SCHEMA_MIGRATION}.sql`,
  import.meta.url,
)
const migrationText = readFileSync(migrationUrl, "utf8")
const checksum = createHash("sha256").update(migrationText).digest("hex")

function reportState(state) {
  console.log(
    `Auth schema: expected version ${EXPECTED_AUTH_SCHEMA_VERSION} ` +
      `(${AUTH_SCHEMA_MIGRATION}), applied ` +
      `${state.appliedVersion === null ? "none" : state.appliedVersion}` +
      `${state.missingObjects.length ? `, missing: ${state.missingObjects.join(", ")}` : ""}.`,
  )
}

/**
 * Preflight data checks that must pass before any DDL: duplicate
 * case-insensitive emails would break the unique index, and status
 * values outside the widened set would break the new constraint.
 * Read-only; aborts before a single statement runs.
 */
async function preflight(state) {
  if (!state.tables.has("workbench_users")) {
    console.log("Preflight: workbench_users does not exist yet (fresh database).")
    return true
  }
  const dupes = await sql`
    SELECT LOWER(email) AS email, COUNT(*)::int AS n FROM workbench_users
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
    SELECT DISTINCT status FROM workbench_users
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
  return true
}

async function apply() {
  const before = await readAuthSchemaState(sql)
  reportState(before)
  if (before.appliedVersion !== null && before.appliedVersion >= EXPECTED_AUTH_SCHEMA_VERSION) {
    if (before.checksum && before.checksum !== checksum) {
      console.error(
        `Migration ${AUTH_SCHEMA_MIGRATION} was already applied with a ` +
          `different file checksum. The applied migration file must ` +
          `never be edited; ship schema changes as a new versioned ` +
          `migration instead. No changes were made.`,
      )
      process.exit(1)
    }
    if (before.missingObjects.length === 0) {
      console.log(
        before.checksum
          ? "Already applied and checksum-verified. Nothing to do."
          : "Already applied (checksum not recorded — applied manually?). " +
              "Required objects verified present. Nothing to do.",
      )
      return
    }
    console.log("Version recorded but objects are missing; re-applying the idempotent migration to repair.")
  }
  if (!(await preflight(before))) process.exit(1)
  const statements = splitSqlStatements(migrationText)
  // One transaction: DDL + version row + checksum commit or roll back
  // together, so the ledger can never claim an unapplied schema.
  await sql.transaction([
    ...statements.map((statement) => sql.query(statement)),
    sql`UPDATE workbench_schema_migrations SET checksum = ${checksum}
        WHERE version = ${EXPECTED_AUTH_SCHEMA_VERSION}`,
  ])
  const after = await readAuthSchemaState(sql)
  reportState(after)
  const verdict = evaluateAuthSchema(after)
  if (!verdict.ok) {
    console.error(`Post-migration verification FAILED: ${verdict.error}`)
    process.exit(1)
  }
  console.log(`Migration ${AUTH_SCHEMA_MIGRATION} applied and verified (version ${EXPECTED_AUTH_SCHEMA_VERSION}).`)
}

async function check() {
  const state = await readAuthSchemaState(sql)
  reportState(state)
  if (
    state.appliedVersion !== null &&
    state.appliedVersion >= EXPECTED_AUTH_SCHEMA_VERSION &&
    state.checksum &&
    state.checksum !== checksum
  ) {
    console.error(
      `Checksum drift: applied ${AUTH_SCHEMA_MIGRATION} does not match ` +
        `the file in this checkout. Do not edit applied migrations; ` +
        `ship a new versioned migration.`,
    )
    process.exit(1)
  }
  const verdict = evaluateAuthSchema(state)
  if (!verdict.ok) {
    console.error(verdict.error)
    process.exit(1)
  }
  console.log("Auth schema verified. No changes were made.")
}

async function rollback() {
  // Preferred mitigation is code rollback (migration 0001 is additive
  // and backward compatible). This path destroys transient auth data,
  // so it needs an explicit, migration-specific confirmation.
  if (process.env.WORKBENCH_MIGRATION_ROLLBACK_CONFIRM !== AUTH_SCHEMA_MIGRATION) {
    console.error(
      `Refusing rollback. Prefer rolling back the application deploy ` +
        `and leaving the additive schema in place. If the schema must ` +
        `go, take a backup first (docs/auth-schema-migration.md), then ` +
        `re-run with WORKBENCH_MIGRATION_ROLLBACK_CONFIRM=${AUTH_SCHEMA_MIGRATION}.`,
    )
    process.exit(1)
  }
  const before = await readAuthSchemaState(sql)
  reportState(before)
  if (before.appliedVersion === null || before.appliedVersion < EXPECTED_AUTH_SCHEMA_VERSION) {
    console.error("Nothing to roll back: the migration is not recorded as applied.")
    process.exit(1)
  }
  const blockers = await sql`
    SELECT
      COUNT(*) FILTER (WHERE status IN ('Pending', 'Rejected'))::int AS pending_or_rejected,
      COUNT(*) FILTER (WHERE must_change_password)::int AS must_change
    FROM workbench_users`
  if (blockers[0].pending_or_rejected > 0 || blockers[0].must_change > 0) {
    console.error(
      `Refusing rollback: ${blockers[0].pending_or_rejected} Pending/Rejected ` +
        `and ${blockers[0].must_change} must-change-password account(s) ` +
        `would be stranded by reverting the status constraint / dropping ` +
        `must_change_password. Resolve those accounts first. No changes were made.`,
    )
    process.exit(1)
  }
  const rollbackText = readFileSync(
    new URL(`../db/migrations/${AUTH_SCHEMA_MIGRATION}.rollback.sql`, import.meta.url),
    "utf8",
  )
  await sql.transaction(
    splitSqlStatements(rollbackText).map((statement) => sql.query(statement)),
  )
  const after = await readAuthSchemaState(sql)
  reportState(after)
  console.log(
    `Rollback of ${AUTH_SCHEMA_MIGRATION} complete. Users and sessions ` +
      `were preserved; approval/OTP/reset/rate-limit data was dropped. ` +
      `The current application build will now fail closed until the ` +
      `migration is re-applied or the code is rolled back too.`,
  )
}

if (mode === "--check") await check()
else if (mode === "--rollback") await rollback()
else await apply()
