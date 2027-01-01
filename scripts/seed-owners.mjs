import { neon } from "@neondatabase/serverless"
import bcrypt from "bcryptjs"
import { randomUUID } from "node:crypto"
import { BOOTSTRAP_OWNER_INSERT_SQL, OWNER_GOVERNANCE_LOCK_SQL, generateTemporaryPassword, parseSeedEmails, planProvisioning } from "./owner-provisioning.mjs"
import { requireMigratedSchema } from "./migration-lib.mjs"

/**
 * Owner provisioning — insert-only and idempotent.
 *
 * Env (values never committed; emails only ever come from env):
 *   DATABASE_URL
 *   OWNER_SEED_EMAILS="owner-a@example.com,owner-b@example.com"
 *   OWNER_SEED_NAMES="Name A,Name B"   (optional)
 *
 * Safety contract:
 * - The existing owner account (and any other existing account) is
 *   preserved exactly: reruns never reset/overwrite password, role, or
 *   status, never promote, and never silently rotate credentials. An
 *   already-existing email is reported as a safe conflict/skip; use a
 *   separate explicit recovery/rotation procedure for it.
 * - Each NEW account gets its own cryptographically random temporary
 *   password (192 bits) generated here, stored only as a bcrypt hash,
 *   with must_change_password = TRUE. At first login (password + email
 *   OTP) the owner must set their own permanent password before any
 *   session is issued; the temporary password then stops working.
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

let created = 0
for (let i = 0; i < plan.length; i++) {
  const { email, action } = plan[i]
  if (action === "skip-existing") {
    // Safe conflict/skip: leave the account and credential untouched.
    console.log(`Account #${i + 1}: already exists — skipped, untouched. Use the separate recovery/rotation procedure if its credential must change.`)
    continue
  }
  const temporaryPassword = generateTemporaryPassword()
  const passwordHash = await bcrypt.hash(temporaryPassword, 12)
  const id = `USR-${randomUUID()}`
  // Insert-only under the governance lock with cap-2: a
  // concurrent/existing row is never overwritten even if the
  // pre-check raced, and bootstrap cannot mint a third Active
  // OWNER (the temporary password is then discarded, never printed).
  const [, inserted] = await sql.transaction([
    sql.query(OWNER_GOVERNANCE_LOCK_SQL, []),
    sql.query(BOOTSTRAP_OWNER_INSERT_SQL,
      [id, names[i] || "Owner", email, passwordHash, true]),
  ])
  if (inserted.length === 0) {
    console.log(`Account #${i + 1}: not created — already exists (skipped, untouched) or the cap of 2 Active OWNERs is reached.`)
    continue
  }
  created += 1
  // One-time handoff to this owner-controlled terminal only.
  console.log(`Created OWNER account #${i + 1} (${email}). Temporary password (shown once, change required at first login): ${temporaryPassword}`)
}
console.log(
  created > 0
    ? "Done. Hand each temporary password to its owner privately, then clear this terminal. Owners sign in with email + temporary password + emailed code, then must set a permanent password."
    : "Done. No accounts created; existing accounts and credentials left untouched.",
)
