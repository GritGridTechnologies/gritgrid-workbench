import { neon } from "@neondatabase/serverless"
import bcrypt from "bcryptjs"
import { randomUUID } from "node:crypto"
import { OWNER_CAP, OWNER_GOVERNANCE_LOCK_SQL, buildBootstrapOwnersInsertSql, decideBootstrapSeed, generateTemporaryPassword, parseSeedEmails } from "./owner-provisioning.mjs"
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
 * script may therefore create exactly the initial equal-owner
 * pair (2 owners, one statement, all-or-nothing) ONLY from a zero-owner,
 * zero-governance-history state, under the governance advisory
 * lock with cap-2 counting pending/in-flight promotion
 * reservations. Once any OWNER row (any status) or any
 * owner-change request/audit row exists it refuses and creates
 * nothing: a second owner, a replacement after demotion or
 * disablement, and any re-promotion must go through the Option C
 * governance flow (initiate -> 24h cooling-off -> execute,
 * durable audit, notify owners; demotion additionally
 * countersigned), never an operator-printed temporary password
 * outside that flow. A single-email seed is refused before any
 * database work (#81 successor; GPT 8289476548 P2): it must not
 * create a sole OWNER or consume bootstrap. Seed both owners
 * in this one run.
 * - The ORIGINAL requested list is decided whole before any
 *   filtering or password generation (#80/#81 successors; GPT
 *   8289226073 / 8289476548 P2): any count other than exactly
 *   two requested emails, or any
 *   already-existing email mixed with new owners, refuses the
 *   entire request and creates nothing -- it is never filtered
 *   down to a partial (single-owner) seed. A rerun whose
 *   requested emails all already exist is a safe no-op: reruns
 *   never reset/overwrite password, role, or status, never
 *   promote, and never silently rotate credentials. Recovery of
 *   an existing account is the forgot-password flow (Active
 *   owners) or a separate explicit owner procedure, not seeding.
 *   An email claimed concurrently between the decision read and
 *   the insert aborts the whole transaction (unique-email
 *   conflict, no per-row skip), leaving no partial bootstrap.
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
if (emails.length !== OWNER_CAP) {
  console.error(
    `Refusing: ${emails.length} owner email(s) requested; the initial ` +
    "bootstrap is exactly the equal-owner pair (2 emails). Nothing " +
    "was created and bootstrap is not consumed. Seed both owners " +
    "in one run, or add later owners through the owner governance flow.")
  process.exit(1)
}

const sql = neon(databaseUrl)
// Canonical migration path only: verify the recorded schema version and
// refuse (without creating/altering anything) until db:migrate has run.
await requireMigratedSchema(sql, "seed-owners")

const existingRows = await sql`SELECT email FROM workbench_users WHERE LOWER(email) = ANY(${emails})`
// Decide the original request whole, before filtering/hashing:
// any count other than the pair, or existing + new mixed, refuses.
const decision = decideBootstrapSeed(emails, existingRows.map((r) => r.email))
if (decision.action === "refuse") {
  console.error(
    decision.reason === "too-many-requested" || decision.reason === "pair-required"
      ? `Refusing: ${emails.length} owner email(s) requested; the initial ` +
        "bootstrap is exactly the equal-owner pair (2 emails). Nothing " +
        "was created and bootstrap is not consumed."
      : "Refusing: a requested email already belongs to an existing " +
        "account while new owners are also requested. The initial pair " +
        "is all-or-nothing and is never filtered down to a partial " +
        "seed; nothing was created and the existing account is " +
        "untouched. Seed both owners from a zero-owner state, or add " +
        "later owners through the owner governance flow.")
  process.exit(1)
}
if (decision.action === "noop") {
  console.log("Done. No accounts created; existing accounts and credentials left untouched.")
  process.exit(0)
}
const batch = []
for (const email of decision.createEmails) {
  const temporaryPassword = generateTemporaryPassword()
  batch.push({
    email,
    name: names[emails.indexOf(email)] || "Owner",
    id: `USR-${randomUUID()}`,
    temporaryPassword,
    passwordHash: await bcrypt.hash(temporaryPassword, 12),
  })
}
// One transaction, one insert statement: governance lock first
// (snapshot after the lock wait), then the atomic initial-pair
// insert whose expiry guard refuses once any owner/governance
// history exists. All-or-nothing; a refusal creates no owner,
// and a concurrent unique-email claim aborts the transaction.
let inserted
try {
  ;[, inserted] = await sql.transaction([
    sql.query(OWNER_GOVERNANCE_LOCK_SQL, []),
    sql.query(buildBootstrapOwnersInsertSql(batch.length),
      batch.flatMap((b) => [b.id, b.name, b.email, b.passwordHash])),
  ])
} catch (error) {
  if (error?.code === "23505") {
    console.error(
      "Refusing: a requested email was claimed concurrently, so the " +
      "whole initial-pair insert was rolled back. No accounts were " +
      "created and no temporary passwords are shown; bootstrap is " +
      "not consumed. Resolve the conflicting account, then seed the " +
      "clean initial pair in one run.")
  } else {
    console.error(
      "Seed failed before completion; no temporary passwords are " +
      "shown. Verify the account state before retrying.")
  }
  process.exit(1)
}
if (inserted.length !== batch.length) {
  console.error(
    "Refusing: bootstrap authority has expired — " +
    "an OWNER account or governance history already exists, or a " +
    "pending promotion reservation holds a cap-2 slot. No accounts " +
    "were created and no temporary passwords are shown. Later " +
    "owners must be added through the owner governance flow " +
    "(initiate, 24h cooling-off, execute), not by seeding.")
  process.exit(1)
}
const createdEmails = new Set(inserted.map((r) => String(r.email).toLowerCase()))
for (const b of batch) {
  if (!createdEmails.has(b.email)) continue
  // One-time handoff to this owner-controlled terminal only.
  console.log(`Created OWNER account (${b.email}). Temporary password (shown once, change required at first login): ${b.temporaryPassword}`)
}
console.log("Done. Hand each temporary password to its owner privately, then clear this terminal. Owners sign in with email + temporary password + emailed code, then must set a permanent password. Bootstrap authority is now expired; later owner changes go through governance.")
