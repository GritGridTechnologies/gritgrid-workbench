import { neon } from "@neondatabase/serverless"
import bcrypt from "bcryptjs"
import { randomUUID } from "node:crypto"
import { OWNER_GOVERNANCE_LOCK_SQL, buildBootstrapOwnersInsertSql, generateTemporaryPassword, parseSeedEmails, planProvisioning } from "./owner-provisioning.mjs"
import { requireMigratedSchema } from "./migration-lib.mjs"

/**
 * Owner bootstrap — initial pair only, insert-only, atomic.
 *
 * Env (values never committed; emails only ever come from env):
 *   DATABASE_URL
 *   OWNER_SEED_EMAILS="owner-a@example.com,owner-b@example.com"
 *   OWNER_SEED_NAMES="Name A,Name B"   (optional)
 *
 * Safety contract (#79 successor; GPT 8288736148, Astra
 * 6585476541): bootstrap authority expires permanently once
 * initial provisioning or any governance history exists. This
 * script may therefore create the initial owner pair (1 or 2
 * owners, one statement, all-or-nothing) ONLY from a zero-owner,
 * zero-governance-history state, under the governance advisory
 * lock with cap-2 counting pending/in-flight promotion
 * reservations. Once any OWNER row (any status) or any
 * owner-change request/audit row exists it refuses and creates
 * nothing: a second owner, a replacement after demotion or
 * disablement, and any re-promotion must go through the Option C
 * governance flow (initiate -> 24h cooling-off -> execute,
 * durable audit, notify owners; demotion additionally
 * countersigned), never an operator-printed temporary password
 * outside that flow. Seeding one owner alone also expires
 * bootstrap; seed both owners in this one run.
 * - An already-existing email is a safe conflict/skip: reruns
 *   never reset/overwrite password, role, or status, never
 *   promote, and never silently rotate credentials. Recovery of
 *   an existing account is the forgot-password flow (Active
 *   owners) or a separate explicit owner procedure, not seeding.
 * - Each NEW account gets its own cryptographically random
 *   temporary password (192 bits) generated here, stored only as
 *   a bcrypt hash, with must_change_password = TRUE. At first
 *   login (password + email OTP) the owner must set their own
 *   permanent password before any session is issued; the
 *   temporary password then stops working. Temporary passwords
 *   are printed only for accounts the insert actually created;
 *   on refusal they are discarded unprinted.
 *
 * Secure one-time handoff: run this ONLY in an owner-controlled local
 * terminal session (never CI, never a logged/shared shell):
 *   DATABASE_URL=... OWNER_SEED_EMAILS=... node scripts/seed-owners.mjs
 * Temporary passwords for newly created accounts are printed once to
 * that terminal. Hand each to its owner over a private channel, then
 * clear the terminal scrollback. They are not written to any file,
 * log, GitHub, or chat. Rerunning prints no passwords (all skipped).
 *
 * Schema: this script performs NO schema migration. It refuses to run
 * until the explicit versioned migration has been applied
 * (`npm run db:migrate`, docs/auth-schema-migration.md) and the
 * expected schema version is recorded in the database.
 */
const databaseUrl = process.env.DATABASE_URL?.trim()
const { emails, error } = parseSeedEmails(process.env.OWNER_SEED_EMAILS)
const names = (process.env.OWNER_SEED_NAMES ?? "").split(",").map((n) => n.trim())

if (!databaseUrl || error) {
  console.error(error ?? "Set DATABASE_URL and OWNER_SEED_EMAILS (comma-separated) before running seed-owners.")
  process.exit(1)
}

const sql = neon(databaseUrl)
// Canonical migration path only: verify the recorded schema version and
// refuse (without creating/altering anything) until db:migrate has run.
await requireMigratedSchema(sql, "seed-owners")

const existingRows = await sql`SELECT email FROM workbench_users WHERE LOWER(email) = ANY(${emails})`
const plan = planProvisioning(emails, existingRows.map((r) => r.email))
const creates = plan
  .map((step, i) => ({ ...step, name: names[i] || "Owner" }))
  .filter((step) => step.action === "create")
for (const step of plan) {
  if (step.action === "skip-existing")
    // Safe conflict/skip: leave the account and credential untouched.
    console.log(`Account ${step.email}: already exists — skipped, untouched. Use the separate recovery/rotation procedure if its credential must change.`)
}
if (creates.length === 0) {
  console.log("Done. No accounts created; existing accounts and credentials left untouched.")
  process.exit(0)
}
if (creates.length > 2) {
  console.error(`Refusing: ${creates.length} new owners requested, cap is 2. Seed at most the initial pair.`)
  process.exit(1)
}

const batch = []
for (const step of creates) {
  const temporaryPassword = generateTemporaryPassword()
  batch.push({
    ...step,
    id: `USR-${randomUUID()}`,
    temporaryPassword,
    passwordHash: await bcrypt.hash(temporaryPassword, 12),
  })
}
// One transaction, one insert statement: governance lock first
// (snapshot after the lock wait), then the atomic initial-pair
// insert whose expiry guard refuses once any owner/governance
// history exists. All-or-nothing; a refusal creates no owner.
const [, inserted] = await sql.transaction([
  sql.query(OWNER_GOVERNANCE_LOCK_SQL, []),
  sql.query(buildBootstrapOwnersInsertSql(batch.length),
    batch.flatMap((b) => [b.id, b.name, b.email, b.passwordHash])),
])
if (inserted.length !== batch.length) {
  console.error(
    "Refusing: bootstrap authority has expired or the batch conflicts — " +
    "an OWNER account or governance history already exists, a pending " +
    "promotion reservation holds a cap-2 slot, or a batch email was " +
    "created concurrently. No accounts were created and no temporary " +
    "passwords are shown. Later owners must be added through the " +
    "owner governance flow (initiate, 24h cooling-off, execute), " +
    "not by seeding.")
  process.exit(1)
}
const createdEmails = new Set(inserted.map((r) => String(r.email).toLowerCase()))
for (const b of batch) {
  if (!createdEmails.has(b.email)) continue
  // One-time handoff to this owner-controlled terminal only.
  console.log(`Created OWNER account (${b.email}). Temporary password (shown once, change required at first login): ${b.temporaryPassword}`)
}
console.log("Done. Hand each temporary password to its owner privately, then clear this terminal. Owners sign in with email + temporary password + emailed code, then must set a permanent password. Bootstrap authority is now expired; later owner changes go through governance.")
