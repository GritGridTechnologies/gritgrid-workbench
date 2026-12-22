import { neon } from "@neondatabase/serverless"
import bcrypt from "bcryptjs"
import { randomUUID } from "node:crypto"

/**
 * Idempotent OWNER seed. Credentials come ONLY from env, never from code:
 *   DATABASE_URL
 *   OWNER_SEED_EMAILS="owner1@example.com,owner2@example.com"
 *   OWNER_SEED_PASSWORD_1=...   (password for first email)
 *   OWNER_SEED_PASSWORD_2=...   (password for second email, etc.)
 *   OWNER_SEED_NAMES="Name One,Name Two"   (optional)
 * Use a UNIQUE strong password per owner and rotate any password that was
 * ever shared in chat. Prints no secrets and no email addresses.
 */
const databaseUrl = process.env.DATABASE_URL?.trim()
const emails = (process.env.OWNER_SEED_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean)
const names = (process.env.OWNER_SEED_NAMES ?? "").split(",").map((n) => n.trim())

if (!databaseUrl || emails.length === 0) {
  console.error("Set DATABASE_URL and OWNER_SEED_EMAILS (comma-separated) before running seed-owners.")
  process.exit(1)
}
const passwords = emails.map((_, i) => process.env[`OWNER_SEED_PASSWORD_${i + 1}`])
if (passwords.some((p) => !p || p.length < 10)) {
  console.error("Set OWNER_SEED_PASSWORD_1..N (each at least 10 chars, unique per owner).")
  process.exit(1)
}
if (new Set(emails).size !== emails.length) {
  console.error("OWNER_SEED_EMAILS contains duplicates; refusing to seed.")
  process.exit(1)
}
if (new Set(passwords).size !== passwords.length) {
  console.error("Owner passwords must be unique per owner; refusing to seed a shared password.")
  process.exit(1)
}

const sql = neon(databaseUrl)
await sql`CREATE TABLE IF NOT EXISTS workbench_users (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('OWNER', 'MANAGER', 'EMPLOYEE')), status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Disabled', 'Pending', 'Rejected')), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), last_login_at TIMESTAMPTZ)`
await sql`CREATE UNIQUE INDEX IF NOT EXISTS workbench_users_email_lower_idx ON workbench_users (LOWER(email))`
await sql`ALTER TABLE workbench_users DROP CONSTRAINT IF EXISTS workbench_users_status_check`
await sql`ALTER TABLE workbench_users ADD CONSTRAINT workbench_users_status_check CHECK (status IN ('Active', 'Disabled', 'Pending', 'Rejected'))`

const allowPromote = process.env.OWNER_SEED_ALLOW_PROMOTE === "1"
for (let i = 0; i < emails.length; i++) {
  const existing = await sql`SELECT role, status FROM workbench_users WHERE LOWER(email) = ${emails[i]} LIMIT 1`
  if (existing.length > 0 && (existing[0].role !== "OWNER" || existing[0].status !== "Active") && !allowPromote) {
    console.error(`Account #${i + 1} exists as ${existing[0].role}/${existing[0].status}; refusing silent promotion. Set OWNER_SEED_ALLOW_PROMOTE=1 to override deliberately.`)
    process.exit(1)
  }
  const passwordHash = await bcrypt.hash(passwords[i], 12)
  const id = `USR-${randomUUID()}`
  await sql`INSERT INTO workbench_users (id, name, email, password_hash, role, status)
    VALUES (${id}, ${names[i] || "Owner"}, ${emails[i]}, ${passwordHash}, 'OWNER', 'Active')
    ON CONFLICT (LOWER(email)) DO UPDATE SET password_hash = EXCLUDED.password_hash,
      role = 'OWNER', status = 'Active', updated_at = NOW()`
  console.log(`Seeded OWNER account #${i + 1} (Active).`)
}
console.log("Done. Owners sign in with email + password, then the emailed one-time code.")
