import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
// @ts-expect-error plain-JS helper shared with the seed script
import { OWNER_CAP, OWNER_GOVERNANCE_LOCK_SQL, buildBootstrapOwnersInsertSql, generateTemporaryPassword, parseSeedEmails, decideBootstrapSeed } from "../scripts/owner-provisioning.mjs"

test("provisioning preserves existing accounts: whole-request decision, never overwrite", () => {
  // #80 successor (GPT 8289226073): the original request is decided
  // whole. Three requested with one existing refuses (never filters
  // to a pair); existing + new refuses (never a partial seed).
  const three = ["existing-owner@example.com", "new-a@example.com", "new-b@example.com"]
  assert.equal(decideBootstrapSeed(three, ["Existing-Owner@Example.com"]).action, "refuse")
  assert.equal(
    decideBootstrapSeed(["existing-owner@example.com", "new-a@example.com"],
      ["existing-owner@example.com"]).reason, "existing-plus-new")
  // Rerun after creation: everything exists, safe no-op untouched.
  // Single-email bootstrap refuses (#81 P2, GPT 8289476548).
  assert.equal(decideBootstrapSeed(["new-a@example.com"], []).reason,
    "pair-required")
  const rerun = decideBootstrapSeed(three.slice(0, 2), three.slice(0, 2))
  assert.equal(rerun.action, "noop")
  assert.deepEqual(rerun.createEmails, [])
})

test("seed emails come from env parsing only; duplicates/invalid refused", () => {
  assert.deepEqual(parseSeedEmails(" A@Example.com , b@example.com ").emails, ["a@example.com", "b@example.com"])
  assert.ok(parseSeedEmails("a@example.com,a@example.com").error)
  assert.ok(parseSeedEmails("not-an-email").error)
  assert.ok(parseSeedEmails("").error)
})

test("temporary passwords are high-entropy and unique per account", () => {
  const passwords = new Set(Array.from({ length: 50 }, () => generateTemporaryPassword()))
  assert.equal(passwords.size, 50)
  for (const pw of passwords) assert.ok(pw.length >= 32) // 24 bytes base64url
  assert.throws(() => generateTemporaryPassword(Buffer.alloc(8)))
})

test("seed script is insert-only: no overwrite/promote/rotate path", () => {
  const seed = readFileSync(new URL("../scripts/seed-owners.mjs", import.meta.url), "utf8")
  assert.match(seed, /buildBootstrapOwnersInsertSql/)
  assert.doesNotMatch(seed, /BOOTSTRAP_OWNER_INSERT_SQL/)
  assert.match(seed, /OWNER_GOVERNANCE_LOCK_SQL/)
  assert.doesNotMatch(seed, /DO UPDATE/)
  assert.doesNotMatch(seed, /OWNER_SEED_PASSWORD|ALLOW_PROMOTE/)
  assert.match(seed, /must_change_password/)
  assert.match(seed, /generateTemporaryPassword\(\)/)
})

test("bootstrap insert: initial pair only, authority then expires (PGlite, exact SQL)", async () => {
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")
  try {
    for (const m of ["0001_auth_schema", "0002_password_reset_purpose",
      "0003_signup_email_verification", "0004_owner_promotion_audit",
      "0005_decision_audit_outbox", "0006_outbox_stepup_audit", "0007_outbox_event_identity", "0008_event_identity_check", "0009_reset_issuance_order"])
      await db.exec(read(`db/migrations/${m}.sql`))
    assert.equal(OWNER_CAP, 2)
    const boot = (owners: [string, string][]) => db.transaction(async (tx: any) => {
      await tx.query(OWNER_GOVERNANCE_LOCK_SQL)
      return tx.query(buildBootstrapOwnersInsertSql(owners.length),
        owners.flatMap(([id, email]) => [id, id, email, "hash"]))
    })
    // Initial equal-owner pair, one atomic statement.
    assert.equal((await boot([
      ["USR-o1", "o1@example.test"], ["USR-o2", "o2@example.test"],
    ])).rows.length, 2)
    // Bootstrap expired: no third, no replacement after disablement.
    assert.equal((await boot([
      ["USR-o3", "o3@example.test"], ["USR-o4", "o4@example.test"],
    ])).rows.length, 0)
    await db.query("UPDATE workbench_users SET status='Disabled' WHERE id='USR-o2'")
    assert.equal((await boot([
      ["USR-o3", "o3@example.test"], ["USR-o4", "o4@example.test"],
    ])).rows.length, 0,
      "vacant slot is refilled only via governance, never seed")
    const owners = await db.query(
      "SELECT COUNT(*)::int AS n FROM workbench_users WHERE role='OWNER'")
    assert.equal((owners.rows[0] as any).n, 2)
  } finally { await db.close() }
})
