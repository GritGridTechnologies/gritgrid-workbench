import { neon } from "@neondatabase/serverless"
import bcrypt from "bcryptjs"
import { randomUUID } from "node:crypto"
import { requireMigratedSchema } from "./migration-lib.mjs"
import { BOOTSTRAP_OWNER_INSERT_SQL, OWNER_GOVERNANCE_LOCK_SQL } from "./owner-provisioning.mjs"

/**
 * Create one OWNER account from env-supplied credentials.
 *
 * Schema: this script performs NO schema migration. It refuses to run
 * until the explicit versioned migration has been applied
 * (`npm run db:migrate`, docs/auth-schema-migration.md). Insert-only:
 * an existing email is a safe skip, never an overwrite/promotion.
 * Prefer scripts/seed-owners.mjs for owner provisioning (temporary
 * password + forced reset); this helper remains for a first owner
 * whose password the operator sets directly.
 */
const databaseUrl = process.env.DATABASE_URL?.trim()
const name = process.env.OWNER_NAME?.trim()
const email = process.env.OWNER_EMAIL?.trim().toLowerCase()
const password = process.env.OWNER_PASSWORD

if (!databaseUrl || !name || !email || !password) {
  console.error("Set DATABASE_URL, OWNER_NAME, OWNER_EMAIL, and OWNER_PASSWORD before running create-owner.")
  process.exit(1)
}

const sql = neon(databaseUrl)
await requireMigratedSchema(sql, "create-owner")

const passwordHash = await bcrypt.hash(password, 12)
const id = `USR-${randomUUID()}`
// Cap-2 under the governance lock: bootstrap cannot mint a third
// Active OWNER, even racing a promotion or another seed run.
const [, inserted] = await sql.transaction([
  sql.query(OWNER_GOVERNANCE_LOCK_SQL, []),
  sql.query(BOOTSTRAP_OWNER_INSERT_SQL, [id, name, email, passwordHash, false]),
])
if (inserted.length === 0) {
  console.log("Not created — account already exists (skipped, untouched) or the cap of 2 Active OWNERs is already reached. Use the separate recovery/rotation procedure if an existing credential must change.")
} else {
  console.log(`Created OWNER account ${email} with id ${id}`)
}
