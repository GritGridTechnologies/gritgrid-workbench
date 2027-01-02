import manifest from "../db/auth-schema.json" with { type: "json" }

/**
 * Auth schema version contract (pure, unit-tested, no DB access).
 *
 * The schema itself is defined exactly once, in
 * db/migrations/ (0001_auth_schema, 0002_password_reset_purpose),
 * and applied explicitly with
 * `npm run db:migrate`. db/auth-schema.json is the shared manifest:
 * the app (this module) and the operator scripts
 * (scripts/migration-lib.mjs) both read the expected version and the
 * required tables/columns from it, so they can never drift apart.
 *
 * The application only ever VERIFIES this contract (see
 * verifyAuthSchema in lib/auth-server.ts). It never runs DDL at
 * startup or during a request; on mismatch it fails closed.
 */
export const EXPECTED_AUTH_SCHEMA_VERSION: number = manifest.version
export const AUTH_SCHEMA_MIGRATION: string = manifest.migration
export const REQUIRED_AUTH_TABLES: readonly string[] = manifest.requiredTables
export const REQUIRED_AUTH_COLUMNS: Readonly<Record<string, readonly string[]>> =
  manifest.requiredColumns

export type AuthSchemaState = {
  /** Highest version recorded in workbench_schema_migrations, or null. */
  appliedVersion: number | null
  /** Required "table" or "table.column" objects absent from the DB. */
  missingObjects: readonly string[]
  /** R581-1146-3 structural ledger error, or null/undefined. */
  ledgerError?: string | null
}

/**
 * R581-1146-3 structural ledger guard, mirror of
 * migrationLedgerError in scripts/migration-lib.mjs (checksum and
 * apply-only rules stay in the runner): integer versions, exactly
 * one row per version, contiguous prefix 1..k, manifest-exact
 * names for known versions. A contiguous newer ledger is allowed
 * here (code rollback); the runner refuses to apply over it.
 */
export function migrationLedgerError(
  rows: ReadonlyArray<{ version: unknown; name: unknown }>,
): string | null {
  const known = new Map(manifest.migrations.map((m) => [m.version, m.name]))
  const seen = new Set<number>()
  const versions: number[] = []
  for (const row of rows) {
    const version = row?.version
    if (typeof version !== "number" || !Number.isInteger(version) || version < 1)
      return `migration ledger has a non-integer version row (${row?.version})`
    if (seen.has(version))
      return `migration ledger has duplicate rows for version ${version}`
    seen.add(version); versions.push(version)
    const expectedName = known.get(version)
    if (expectedName !== undefined && row.name !== expectedName)
      return `migration ledger version ${version} recorded as ` +
        `${row.name}, expected name ${expectedName}`
  }
  versions.sort((a, b) => a - b)
  for (let i = 0; i < versions.length; i++)
    if (versions[i] !== i + 1)
      return `migration ledger is not contiguous: version ${i + 1} ` +
        `missing (gap) while version ${versions[i]} is recorded`
  return null
}

export type AuthSchemaVerdict = { ok: true } | { ok: false; error: string }

/**
 * Decide whether the database may serve auth traffic. A newer applied
 * version is accepted (migrations must stay backward compatible, so a
 * code rollback never needs a schema rollback); anything older, absent,
 * or missing required objects fails closed. A version row alone is not
 * trusted: required tables/columns must actually exist.
 */
export function evaluateAuthSchema(state: AuthSchemaState): AuthSchemaVerdict {
  if (state.ledgerError) {
    return {
      ok: false,
      error:
        `Workbench auth database migration ledger is invalid: ` +
        `${state.ledgerError}. Failing closed; resolve the ledger ` +
        `manually (docs/auth-schema-migration.md) — no schema ` +
        `changes are made at runtime.`,
    }
  }
  // R571W-1: NaN/fractional/string applied version must fail
  // closed -- NaN < expected is false and previously read ok.
  if (typeof state.appliedVersion !== "number" ||
      !Number.isInteger(state.appliedVersion) ||
      state.appliedVersion < EXPECTED_AUTH_SCHEMA_VERSION) {
    return {
      ok: false,
      error:
        `Workbench auth database schema is not migrated ` +
        `(expected version ${EXPECTED_AUTH_SCHEMA_VERSION} via ${AUTH_SCHEMA_MIGRATION}, ` +
        `found ${state.appliedVersion === null ? "none" : state.appliedVersion}). ` +
        `Run the explicit migration (npm run db:migrate) — see ` +
        `docs/auth-schema-migration.md. Failing closed; no schema ` +
        `changes are made at runtime.`,
    }
  }
  if (state.missingObjects.length > 0) {
    return {
      ok: false,
      error:
        `Workbench auth database schema version ${state.appliedVersion} is ` +
        `recorded but required objects are missing: ` +
        `${state.missingObjects.join(", ")}. Re-run the explicit migration ` +
        `(npm run db:migrate) — see docs/auth-schema-migration.md. ` +
        `Failing closed; no schema changes are made at runtime.`,
    }
  }
  return { ok: true }
}

/**
 * Compute which required objects are missing from an information_schema
 * snapshot: `tables` holds present table names, `columns` holds present
 * "table.column" names.
 */
export function missingAuthObjects(
  tables: ReadonlySet<string>,
  columns: ReadonlySet<string>,
): string[] {
  const missing: string[] = []
  for (const table of REQUIRED_AUTH_TABLES) {
    if (!tables.has(table)) missing.push(table)
  }
  for (const [table, required] of Object.entries(REQUIRED_AUTH_COLUMNS)) {
    for (const column of required) {
      if (!columns.has(`${table}.${column}`)) missing.push(`${table}.${column}`)
    }
  }
  return missing
}
