import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

// @ts-expect-error plain .mjs harness has no type declarations
import { disposablePgConfig, disposableTargetError, productionSql } from "../scripts/two-connection-pg-proof.mjs"

/**
 * WB112: two-connection PostgreSQL proof harness guards.
 *
 * The harness itself needs a real disposable PostgreSQL and is run
 * explicitly (npm run test:pg-two-connection); it is NOT part of
 * test:unit and CI green does not claim the proof ran. These tests
 * pin the disposable-only target guard and that the harness runs
 * the production SQL constants, so it can never be pointed at
 * production or drift into proving look-alike SQL.
 */
const root = new URL("../", import.meta.url)
const read = (p: string) => readFileSync(new URL(p, root), "utf8")
const good = {
  WB_DISPOSABLE_PG_URL:
    "postgres://postgres@127.0.0.1:55432/wb_disposable_proof",
  WB_DISPOSABLE_PG_CONFIRM: "disposable-only",
}

test("WB112 guard accepts only loopback disposable targets", () => {
  assert.equal(disposableTargetError(good), null)
  assert.match(disposableTargetError({}), /not set/)
  assert.match(
    disposableTargetError({ ...good, WB_DISPOSABLE_PG_CONFIRM: "yes" }),
    /disposable-only/,
  )
  assert.match(
    disposableTargetError({
      ...good,
      WB_DISPOSABLE_PG_URL:
        "postgres://u@ep-prod.example.neon.tech/wb_disposable_proof",
    }),
    /non-loopback/,
  )
  assert.match(
    disposableTargetError({
      ...good,
      WB_DISPOSABLE_PG_URL: "postgres://postgres@127.0.0.1:5432/workbench",
    }),
    /must contain disposable, proof or test/,
  )
  assert.match(
    disposableTargetError({ ...good, DATABASE_URL: good.WB_DISPOSABLE_PG_URL }),
    /must differ from DATABASE_URL/,
  )
  assert.match(
    disposableTargetError({
      ...good,
      WB_DISPOSABLE_PG_URL: "https://127.0.0.1/wb_disposable_proof",
    }),
    /postgres:/,
  )
})

test("WB113 guard rejects pg query/fragment target overrides (GPT #112 P1)", () => {
  // Each of these passed the #112 guard (returned null) while pg
  // would connect elsewhere: loopback authority, disposable path,
  // effective target overridden by the query string.
  for (const suffix of [
    "?host=evil.example.com",
    "?hostaddr=203.0.113.9",
    "?database=production",
    "?dbname=production",
    "?sslmode=require&host=evil.example.com",
    "?options=-csearch_path%3Devil",
    "#host=evil.example.com",
  ]) {
    assert.match(
      disposableTargetError({
        ...good,
        WB_DISPOSABLE_PG_URL: `postgres://postgres@127.0.0.1:55432/wb_disposable_proof${suffix}`,
      }),
      /query parameters or a fragment/,
      suffix,
    )
  }
  // Multi-host authority and encoded separators never validate.
  for (const url of [
    "postgres://postgres@127.0.0.1,evil.example.com/wb_disposable_proof",
    "postgres://postgres@127.0.0.1/wb%5fdisposable%5fproof%3fhost%3devil",
    "postgres://postgres@127.0.0.1/wb_disposable_proof/extra",
    "postgres://postgres@127.0.0.1/protestation", // substring, not a segment
    "postgres://postgres@127.0.0.1/latest", // contains "test", not a segment
  ]) {
    assert.notEqual(
      disposableTargetError({ ...good, WB_DISPOSABLE_PG_URL: url }),
      null,
      url,
    )
  }
  // Effective config is explicit and exactly the validated target.
  assert.deepEqual(disposablePgConfig(good).config, {
    host: "127.0.0.1",
    port: 55432,
    database: "wb_disposable_proof",
    user: "postgres",
    password: "",
    ssl: false,
    application_name: "wb-two-connection-proof",
    options: "",
  })
  const harness = read("scripts/two-connection-pg-proof.mjs")
  assert.doesNotMatch(harness, /connectionString/,
    "pg must never receive the raw connection string")
  assert.match(harness, /new pg\.Client\(config\)/)
})

test("WB112 harness runs production SQL over two connections", () => {
  const harness = read("scripts/two-connection-pg-proof.mjs")
  for (const name of [
    "OWNER_GOVERNANCE_LOCK_SQL",
    "NOTIFICATION_OUTBOX_CLAIM_SQL",
    "RATE_LIMIT_RESERVE_ATTEMPT_SQL",
  ]) {
    assert.ok(harness.includes(name), `harness must run ${name}`)
    assert.ok(productionSql(name).length > 20, `${name} must extract`)
  }
  assert.match(productionSql("NOTIFICATION_OUTBOX_CLAIM_SQL"), /SKIP LOCKED/)
  assert.doesNotMatch(
    productionSql("NOTIFICATION_OUTBOX_CLAIM_SQL"),
    /\$\{/,
    "template placeholders must be substituted",
  )
  assert.match(harness, /new pg\.Client/)
  assert.match(harness, /already holds workbench_\* tables/)
  const pkg = JSON.parse(read("package.json"))
  assert.equal(
    pkg.scripts["test:pg-two-connection"],
    "node scripts/two-connection-pg-proof.mjs",
  )
  assert.ok(pkg.devDependencies.pg, "pg must be a devDependency only")
  assert.equal(pkg.dependencies.pg, undefined)
})

test("WB115 guard refuses PG environment fallback", () => {
  for (const key of [
    "PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER",
    "PGPASSWORD", "PGPASSFILE", "PGSERVICE", "PGSSLMODE",
    "PGOPTIONS", "PGCONNECT_TIMEOUT", "PGAPPNAME",
  ]) {
    assert.match(
      disposableTargetError({ ...good, [key]: "evil.example.com" }),
      /environment fallback is refused/,
      key,
    )
  }
  // No user in URL: never fall back to OS user / PGUSER.
  assert.match(
    disposableTargetError({
      ...good,
      WB_DISPOSABLE_PG_URL: "postgres://127.0.0.1:55432/wb_disposable_proof",
    }),
    /must name a user/,
  )
})
