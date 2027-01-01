import { neon } from "@neondatabase/serverless"
import bcrypt from "bcryptjs"
import { randomUUID } from "node:crypto"
import { requireMigratedSchema } from "./migration-lib.mjs"
import { BOOTSTRAP_FIRST_OWNER_INSERT_SQL, OWNER_GOVERNANCE_LOCK_SQL, validateBootstrapPassword } from "./owner-provisioning.mjs"

/**
 * Create one OWNER account from env-supplied credentials.
 *
 * Schema: this script performs NO schema migration. It refuses to run
 * until the explicit versioned migration has been applied
 * (`npm run db:migrate`, docs/auth-schema-migration.md). Insert-only:
 * an existing email is a safe skip, never an overwrite/promotion.
 * First-owner ONLY, bootstrap-expiring (#78 P2-4, #79
 * successor): once any OWNER row (any status) or any governance
 * history exists this refuses -- a second or replacement equal
 * owner must come via the governance flow (initiate, 24h
 * cooling-off, execute, audit, notify), never a singular
 * operator-known password the existing owner never hears about,
 * and never by refilling a demoted/disabled vacancy. The initial
 * pair may instead be seeded atomically by seed-owners from the
 * same zero-owner, zero-history state. Even the first owner is created with
 * must_change_password=true, so the operator-set password must be
 * rotated at first login (password + emailed OTP) before any
 * session or owner authority.
 */
const databaseUrl = process.env.DATABASE_URL?.trim()
const name = process.env.OWNER_NAME?.trim()
const email = process.env.OWNER_EMAIL?.trim().toLowerCase()
const password = process.env.OWNER_PASSWORD

if (!databaseUrl || !name || !email || !password) {
  console.error("Set DATABASE_URL, OWNER_NAME, OWNER_EMAIL, and OWNER_PASSWORD before running create-owner.")
  process.exit(1)
}

const policyError = validateBootstrapPassword(password)
if (policyError) {
  console.error(policyError)
  process.exit(1)
}
const sql = neon(databaseUrl)
await requireMigratedSchema(sql, "create-owner")

const passwordHash = await bcrypt.hash(password, 12)
const id = `USR-${randomUUID()}`
// First-owner-only, bootstrap-expiry-guarded, under the
// governance lock, forced rotation on.
const [, inserted] = await sql.transaction([
  sql.query(OWNER_GOVERNANCE_LOCK_SQL, []),
  sql.query(BOOTSTRAP_FIRST_OWNER_INSERT_SQL, [id, name, email, passwordHash, true]),
])
if (inserted.length === 0) {
  console.log("Not created — bootstrap authority has expired (an OWNER account or governance history already exists; later owners must come through the governance flow), or the account already exists (skipped, untouched).")
} else {
  console.log(`Created first OWNER account ${email} with id ${id}. Password rotation is required at first login.`)
}
