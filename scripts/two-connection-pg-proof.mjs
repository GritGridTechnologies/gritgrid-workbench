import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import pg from "pg"
import {
  AUTH_SCHEMA_MIGRATIONS,
  checksumLedgerStatement,
  splitSqlStatements,
} from "./migration-lib.mjs"

/**
 * WB112 two-connection PostgreSQL proof harness (disposable only).
 *
 * PGlite is single-connection WASM and cannot prove advisory-lock,
 * SKIP LOCKED claim or concurrent-reserve behaviour across real
 * connections. This harness runs the production SQL constants from
 * lib/auth-flow.ts over TWO real `pg` connections against a fresh
 * disposable PostgreSQL, after applying migrations 0001-0009 the
 * same way scripts/migrate.mjs does (one transaction per migration,
 * ledger + checksum).
 *
 * Safety: the target must be loopback, its database name must say
 * disposable/proof/test as a whole segment, WB_DISPOSABLE_PG_CONFIRM
 * must be exactly "disposable-only", and the URL must differ from
 * DATABASE_URL. Query parameters/fragments are rejected and pg
 * receives an explicit validated config, never the raw string, so
 * connection-string overrides cannot retarget the client (WB113).
 * A database that already holds workbench_* tables is refused:
 * fresh disposable databases only, never production or preview.
 * The connection string is never printed.
 *
 *   WB_DISPOSABLE_PG_URL=postgres://.../wb_disposable_proof \
 *   WB_DISPOSABLE_PG_CONFIRM=disposable-only \
 *     npm run test:pg-two-connection
 *
 * Exit 0 + one JSON summary line on success; non-zero otherwise.
 * This harness applies migrations only to that disposable target;
 * it authorises no production migration, merge or deploy.
 */

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"])

/**
 * WB113: validate the EFFECTIVE target, not just the URL authority.
 * The pg connection-string parser honours query overrides (host,
 * hostaddr, database/dbname, ssl, ...) that can silently retarget
 * the client away from the loopback authority the guard checked
 * (GPT #112 P1). So: reject ALL query parameters and fragments,
 * multi-host authorities and encoded separators, require the
 * disposable/proof/test token as a whole name segment, and hand
 * pg an explicit config object built from the validated fields —
 * never the raw connection string — so no override can apply.
 */
const PG_ENV_FALLBACK_KEYS = [
  "PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER",
  "PGPASSWORD", "PGPASSFILE", "PGSERVICE", "PGSERVICEFILE",
  "PGSSLMODE", "PGOPTIONS", "PGCONNECT_TIMEOUT", "PGAPPNAME",
]

export function disposablePgConfig(env) {
  // WB115: no libpq-style environment fallback may influence the
  // effective target/identity; the validated URL is the only input.
  for (const key of PG_ENV_FALLBACK_KEYS)
    if (env?.[key])
      return { error: `${key} must be unset: PG environment fallback is refused` }
  const url = env?.WB_DISPOSABLE_PG_URL?.trim()
  if (!url) return { error: "WB_DISPOSABLE_PG_URL is not set" }
  if (env?.WB_DISPOSABLE_PG_CONFIRM !== "disposable-only")
    return { error: 'WB_DISPOSABLE_PG_CONFIRM must be exactly "disposable-only"' }
  if (env?.DATABASE_URL?.trim() && env.DATABASE_URL.trim() === url)
    return { error: "WB_DISPOSABLE_PG_URL must differ from DATABASE_URL" }
  if (/[\s\\\u0000-\u001f\u007f]/.test(url))
    return { error: "WB_DISPOSABLE_PG_URL must not contain whitespace, backslashes or controls" }
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return { error: "WB_DISPOSABLE_PG_URL is not a valid URL" }
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol))
    return { error: "WB_DISPOSABLE_PG_URL must use postgres:// or postgresql://" }
  if (parsed.search || parsed.hash)
    return {
      error:
        "WB_DISPOSABLE_PG_URL must not carry query parameters or a fragment: pg query overrides (host/hostaddr/database) can retarget the client",
    }
  const host = parsed.hostname.toLowerCase()
  if (host.includes(",") || !LOOPBACK_HOSTS.has(host))
    return {
      error: `refusing non-loopback host ${parsed.hostname}: disposable proof is loopback-only`,
    }
  let dbName, user, password
  try {
    dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ""))
    user = decodeURIComponent(parsed.username)
    password = decodeURIComponent(parsed.password)
  } catch {
    return { error: "WB_DISPOSABLE_PG_URL has malformed percent-encoding" }
  }
  if (!/^[A-Za-z0-9_-]+$/.test(dbName))
    return { error: `database name "${dbName}" must be a single [A-Za-z0-9_-] name` }
  if (!/(^|[_-])(disposable|proof|test)([_-]|$)/i.test(dbName))
    return {
      error: `database name "${dbName}" must contain disposable, proof or test as a whole segment`,
    }
  const port = parsed.port ? Number(parsed.port) : 5432
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    return { error: `invalid port "${parsed.port}"` }
  if (!user)
    return { error: "WB_DISPOSABLE_PG_URL must name a user (no OS/PGUSER fallback)" }
  // Every field pinned explicitly (incl. empty password, ssl off)
  // so no driver/OS/environment default can fill a gap.
  return {
    config: {
      host: host === "[::1]" ? "::1" : host,
      port,
      database: dbName,
      user,
      password,
      ssl: false,
      application_name: "wb-two-connection-proof",
      options: "",
    },
  }
}

export function disposableTargetError(env) {
  return disposablePgConfig(env).error ?? null
}

/** Extract a production SQL template constant from lib/auth-flow.ts. */
export function productionSql(name, source) {
  const text =
    source ??
    readFileSync(new URL("../lib/auth-flow.ts", import.meta.url), "utf8")
  const match = text.match(
    new RegExp(`export const ${name} =\\s*\`([\\s\\S]*?)\``),
  )
  if (!match) throw new Error(`production SQL constant ${name} not found`)
  const maxAttempts = text.match(
    /NOTIFICATION_OUTBOX_MAX_ATTEMPTS = (\d+)/,
  )?.[1]
  return match[1].replaceAll(
    "${NOTIFICATION_OUTBOX_MAX_ATTEMPTS}",
    maxAttempts ?? "5",
  )
}

function assert(condition, label) {
  if (!condition) throw new Error(`proof failed: ${label}`)
  return label
}

async function applyMigrations(client) {
  const existing = await client.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name LIKE 'workbench\\_%'`,
  )
  if (existing.rows.length > 0)
    throw new Error(
      "refusing: disposable database already holds workbench_* tables; use a fresh disposable database",
    )
  for (const { version, name } of AUTH_SCHEMA_MIGRATIONS) {
    const text = readFileSync(
      new URL(`../db/migrations/${name}.sql`, import.meta.url),
      "utf8",
    )
    const checksum = createHash("sha256").update(text).digest("hex")
    await client.query("BEGIN")
    try {
      await client.query("SET LOCAL search_path TO public")
      for (const statement of splitSqlStatements(text))
        await client.query(statement)
      await client.query(
        checksumLedgerStatement({ version, name, checksum }),
      )
      await client.query("COMMIT")
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    }
  }
}

export async function runProof(env = process.env) {
  const { config, error: targetError } = disposablePgConfig(env)
  if (targetError) throw new Error(targetError)
  // Explicit validated config only: never the raw connection
  // string, so pg query overrides cannot retarget the client.
  const a = new pg.Client(config)
  const b = new pg.Client(config)
  const checks = []
  await a.connect()
  await b.connect()
  try {
    const pidA = (await a.query("SELECT pg_backend_pid() AS pid")).rows[0].pid
    const pidB = (await b.query("SELECT pg_backend_pid() AS pid")).rows[0].pid
    checks.push(assert(pidA !== pidB, "two distinct backend connections"))

    await applyMigrations(a)
    const ledger = await b.query(
      `SELECT version, name, checksum FROM public.workbench_schema_migrations
       ORDER BY version`,
    )
    checks.push(
      assert(
        ledger.rows.length === AUTH_SCHEMA_MIGRATIONS.length &&
          ledger.rows.every(
            (row, i) =>
              row.version === AUTH_SCHEMA_MIGRATIONS[i].version &&
              row.name === AUTH_SCHEMA_MIGRATIONS[i].name &&
              /^[0-9a-f]{64}$/.test(row.checksum ?? ""),
          ),
        "migrations 0001-0009 applied, ledger one row per version with checksums",
      ),
    )

    // Governance advisory lock: B must block while A holds it in an
    // open transaction, then acquire after A commits.
    const lockSql = productionSql("OWNER_GOVERNANCE_LOCK_SQL")
    await a.query("BEGIN")
    await a.query(lockSql)
    await b.query("SET statement_timeout = 400")
    let blocked = false
    await b.query("BEGIN")
    try {
      await b.query(lockSql)
    } catch {
      blocked = true
    }
    await b.query("ROLLBACK")
    await b.query("SET statement_timeout = 0")
    checks.push(assert(blocked, "governance advisory lock blocks second connection"))
    await a.query("COMMIT")
    await b.query("BEGIN")
    await b.query(lockSql)
    await b.query("COMMIT")
    checks.push(assert(true, "governance advisory lock acquired after holder commits"))

    // Outbox claim race: one due row, two workers, exactly one claim.
    await a.query(
      `INSERT INTO workbench_notification_outbox
         (id, kind, recipient, subject, body, status, attempts, next_attempt_at)
       VALUES ('wb112-proof-row', 'owner-change', 'proof@example.invalid',
               'proof', 'proof', 'pending', 0, NOW() - interval '1 minute')`,
    )
    const claimSql = productionSql("NOTIFICATION_OUTBOX_CLAIM_SQL")
    const [claimA, claimB] = await Promise.all([
      a.query(claimSql, [1, "wb112-worker-a"]),
      b.query(claimSql, [1, "wb112-worker-b"]),
    ])
    checks.push(
      assert(
        claimA.rows.length + claimB.rows.length === 1,
        "outbox SKIP LOCKED claim: exactly one of two workers claims the row",
      ),
    )

    // Step-up reserve race: 25 concurrent reserves across both
    // connections must yield counts exactly 1..25, markers written.
    const reserveSql = productionSql("RATE_LIMIT_RESERVE_ATTEMPT_SQL")
    const reserves = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        (i % 2 === 0 ? a : b).query(reserveSql, [
          "wb112-stepup-key",
          900,
          `wb112-attempt-${i}`,
        ]),
      ),
    )
    const counts = reserves.map((r) => r.rows[0].count).sort((x, y) => x - y)
    checks.push(
      assert(
        counts.every((count, i) => count === i + 1) &&
          reserves.every((r) => r.rows[0].marker_written === true),
        "step-up reserve: 25 concurrent counts are exactly 1..25 with markers",
      ),
    )
    return { ok: true, checks }
  } finally {
    await a.end().catch(() => {})
    await b.end().catch(() => {})
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runProof()
    .then((summary) => console.log(JSON.stringify(summary)))
    .catch((error) => {
      console.error(error.message)
      process.exit(1)
    })
}
