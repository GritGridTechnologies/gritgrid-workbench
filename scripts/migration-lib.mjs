import { readFileSync } from "node:fs"

/**
 * Shared auth-schema contract for operator scripts (migrate, seed,
 * create-owner). The manifest db/auth-schema.json is the single source
 * for the expected version, the ordered migration list, and required
 * objects; the app reads the same file via lib/auth-schema.ts. The
 * schema itself is defined exactly once, in the versioned files under
 * db/migrations/ (0001_auth_schema, 0002_password_reset_purpose, ...).
 *
 * Nothing in here runs DDL. Scripts either apply the migration
 * explicitly (scripts/migrate.mjs) or verify-and-refuse (seed scripts).
 */
export const authSchemaManifest = JSON.parse(
  readFileSync(new URL("../db/auth-schema.json", import.meta.url), "utf8"),
)
export const EXPECTED_AUTH_SCHEMA_VERSION = authSchemaManifest.version
export const AUTH_SCHEMA_MIGRATION = authSchemaManifest.migration
/** Ordered migrations the runner applies to reach the expected version. */
export const AUTH_SCHEMA_MIGRATIONS = authSchemaManifest.migrations


/**
 * R581-1146-3 ledger guard (migration-apply gate): validate the
 * recorded migration ledger rows before any DDL. Returns an error
 * string, or null when the ledger is sound:
 *  - every version is an integer, exactly one row per version
 *    (row-count; duplicates never collapse silently);
 *  - recorded versions form a contiguous prefix 1..k (a hole or a
 *    lone later version is not a partial apply, it is corruption);
 *  - a known version's recorded name matches the manifest exactly;
 *  - with `checksums` (Map version -> file sha256), a recorded
 *    checksum that differs refuses (missing legacy checksum is
 *    tolerated; present-but-wrong never is);
 *  - with `forApply`, a version this checkout does not know
 *    (future ledger) refuses, so an older checkout never applies
 *    over a newer schema. Structural reads tolerate it.
 */
export function migrationLedgerError(rows, options = {}) {
  const known = new Map(AUTH_SCHEMA_MIGRATIONS.map((m) => [m.version, m.name]))
  const seen = new Set()
  const versions = []
  for (const row of rows ?? []) {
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
    if (expectedName === undefined && options.forApply)
      return `migration ledger records unknown/newer version ${version} ` +
        `this checkout does not know; refusing to apply over it`
    const fileChecksum = options.checksums?.get(version)
    if (fileChecksum && row.checksum && row.checksum !== fileChecksum)
      return `migration ledger version ${version} checksum mismatch: ` +
        `the applied file was edited; ship a new migration instead`
  }
  versions.sort((a, b) => a - b)
  for (let i = 0; i < versions.length; i++)
    if (versions[i] !== i + 1)
      return `migration ledger is not contiguous: version ${i + 1} ` +
        `missing (gap) while version ${versions[i]} is recorded`
  return null
}

/**
 * R581-1146-3: checksum ledger write as ONE statement that raises
 * unless exactly one row matches version+name, so it rolls back
 * the whole migration transaction instead of silently updating
 * zero (or several) ledger rows. Version/name/checksum are
 * validated before interpolation (integer, manifest-shaped name,
 * 64-hex sha256), so no untrusted text reaches the SQL.
 */
export function checksumLedgerStatement(migration) {
  const { version, name, checksum } = migration ?? {}
  if (!Number.isInteger(version) || version < 1 ||
      !/^[0-9]{4}_[a-z0-9_]+$/.test(name ?? "") ||
      !/^[0-9a-f]{64}$/.test(checksum ?? ""))
    throw new Error("invalid migration identity for checksum ledger write")
  return `DO $ledger$ DECLARE n INT; BEGIN
    UPDATE public.workbench_schema_migrations
       SET checksum = '${checksum}'
     WHERE version = ${version} AND name = '${name}';
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n <> 1 THEN
      RAISE EXCEPTION 'checksum ledger write for version % affected % rows, expected exactly 1', ${version}, n;
    END IF;
  END $ledger$`
}

/**
 * Mirror of evaluateAuthSchema in lib/auth-schema.ts (same manifest,
 * same verdicts; unit tests pin both to the manifest). A newer applied
 * version is accepted; older/absent/missing-objects fails closed.
 */
export function evaluateAuthSchema({ appliedVersion, missingObjects, ledgerError }) {
  if (ledgerError) {
    return {
      ok: false,
      error:
        `Workbench auth database migration ledger is invalid: ` +
        `${ledgerError}. Refusing to continue; resolve the ledger ` +
        `manually (docs/auth-schema-migration.md) — this script ` +
        `never creates or alters tables.`,
    }
  }
  if (typeof appliedVersion !== "number" || !Number.isInteger(appliedVersion) ||
      appliedVersion < EXPECTED_AUTH_SCHEMA_VERSION) {
    return {
      ok: false,
      error:
        `Workbench auth database schema is not migrated ` +
        `(expected version ${EXPECTED_AUTH_SCHEMA_VERSION} via ${AUTH_SCHEMA_MIGRATION}, ` +
        `found ${appliedVersion === null ? "none" : appliedVersion}). ` +
        `Run the explicit migration first (npm run db:migrate) — see ` +
        `docs/auth-schema-migration.md. Refusing to continue; this ` +
        `script never creates or alters tables.`,
    }
  }
  if (missingObjects.length > 0) {
    return {
      ok: false,
      error:
        `Workbench auth database schema version ${appliedVersion} is ` +
        `recorded but required objects are missing: ` +
        `${missingObjects.join(", ")}. Re-run the explicit migration ` +
        `(npm run db:migrate) — see docs/auth-schema-migration.md. ` +
        `Refusing to continue; this script never creates or alters tables.`,
    }
  }
  return { ok: true }
}

export function missingAuthObjects(tables, columns) {
  const missing = []
  for (const table of authSchemaManifest.requiredTables) {
    if (!tables.has(table)) missing.push(table)
  }
  for (const [table, required] of Object.entries(authSchemaManifest.requiredColumns)) {
    for (const column of required) {
      if (!columns.has(`${table}.${column}`)) missing.push(`${table}.${column}`)
    }
  }
  return missing
}

/** Read-only snapshot of the recorded version + required objects.
 * R585-2: pinned to the public schema end-to-end, so a hostile
 * search_path shadow cannot redirect the ledger/state view away
 * from the migrated public schema. */
export async function readAuthSchemaState(sql) {
  const tableRows = await sql`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name = ANY(${authSchemaManifest.requiredTables})`
  const tables = new Set(tableRows.map((r) => r.table_name))
  const columnRows = await sql`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = ANY(${Object.keys(authSchemaManifest.requiredColumns)})`
  const columns = new Set(columnRows.map((r) => `${r.table_name}.${r.column_name}`))
  let appliedVersion = null
  let checksum = null
  const appliedMigrations = new Map()
  let ledgerRows = []
  if (tables.has("workbench_schema_migrations")) {
    const rows = await sql`
      SELECT version, name, checksum FROM public.workbench_schema_migrations
      ORDER BY version ASC`
    ledgerRows = rows
    for (const row of rows) {
      appliedMigrations.set(Number(row.version), row.checksum ?? null)
    }
    if (rows.length > 0) {
      const latest = rows[rows.length - 1]
      appliedVersion = Number(latest.version)
      checksum = latest.checksum ?? null
    }
  }
  return {
    appliedVersion,
    checksum,
    appliedMigrations,
    ledgerRows,
    // R581-1146-3: structural ledger validity travels with the
    // state so every consumer fails closed on a corrupt ledger.
    ledgerError: migrationLedgerError(ledgerRows),
    tables,
    missingObjects: missingAuthObjects(tables, columns),
  }
}

/**
 * Guard for seed/provisioning scripts: refuse (exit 1, clear message)
 * until the expected schema version is present. Never migrates.
 */
export async function requireMigratedSchema(sql, scriptName) {
  const state = await readAuthSchemaState(sql)
  const verdict = evaluateAuthSchema(state)
  if (!verdict.ok) {
    console.error(`${scriptName}: ${verdict.error}`)
    process.exit(1)
  }
  return state
}

/**
 * Split a migration file into individual statements for transactional
 * execution over the Neon HTTP driver (which takes one statement per
 * query). Handles line/block comments, single-quoted strings ('' is an
 * escaped quote), double-quoted identifiers, and dollar-quoted bodies
 * ($$ ... $$, $tag$ ... $tag$) such as DO blocks.
 */
export function splitSqlStatements(text) {
  const statements = []
  let current = ""
  let i = 0
  const push = () => {
    const stmt = current.trim().replace(/;$/, "").trim()
    if (stmt) statements.push(stmt)
    current = ""
  }
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1] ?? ""
    if (ch === "-" && next === "-") {
      const end = text.indexOf("\n", i)
      i = end === -1 ? text.length : end
      continue
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2)
      i = end === -1 ? text.length : end + 2
      continue
    }
    if (ch === "'") {
      let j = i + 1
      while (j < text.length) {
        if (text[j] === "'") {
          if (text[j + 1] === "'") { j += 2; continue }
          break
        }
        j++
      }
      current += text.slice(i, j + 1)
      i = j + 1
      continue
    }
    if (ch === '"') {
      const end = text.indexOf('"', i + 1)
      const j = end === -1 ? text.length : end + 1
      current += text.slice(i, j)
      i = j
      continue
    }
    if (ch === "$") {
      const match = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(text.slice(i))
      if (match) {
        const tag = match[0]
        const end = text.indexOf(tag, i + tag.length)
        const j = end === -1 ? text.length : end + tag.length
        current += text.slice(i, j)
        i = j
        continue
      }
    }
    if (ch === ";") {
      push()
      i++
      continue
    }
    current += ch
    i++
  }
  push()
  return statements
}
