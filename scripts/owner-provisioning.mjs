import { randomBytes } from "node:crypto"

/**
 * Pure helpers for owner provisioning (unit-tested, no DB, no secrets).
 *
 * Contract: provisioning is insert-only and idempotent. An email that
 * already exists — including the pre-existing owner account — is a
 * safe conflict/skip: its password, role, and status are never reset,
 * overwritten, promoted, or silently rotated by a seed rerun. Recovery
 * or rotation of an existing account is a separate, explicit procedure.
 */

export function parseSeedEmails(raw) {
  const emails = (raw ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
  if (emails.length === 0) return { emails, error: "OWNER_SEED_EMAILS is empty." }
  if (emails.some((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 254))
    return { emails, error: "OWNER_SEED_EMAILS contains an invalid email address." }
  if (new Set(emails).size !== emails.length)
    return { emails, error: "OWNER_SEED_EMAILS contains duplicates; refusing to seed." }
  return { emails, error: null }
}

/**
 * Decide, per requested email, whether to create or skip. Existing
 * accounts (any role/status, matched case-insensitively) are always
 * skipped untouched.
 */
export function planProvisioning(requestedEmails, existingEmails) {
  const existing = new Set([...existingEmails].map((e) => String(e).trim().toLowerCase()))
  return requestedEmails.map((email) => ({
    email,
    action: existing.has(email) ? "skip-existing" : "create",
  }))
}

/**
 * Separate cryptographically random temporary password per new account:
 * 24 random bytes (192 bits), base64url. Generated only inside the
 * secure seed run; never stored anywhere except as a bcrypt hash.
 */
export function generateTemporaryPassword(bytes = randomBytes(24)) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 24)
    throw new Error("Temporary password requires at least 24 random bytes.")
  return bytes.toString("base64url")
}

/**
 * Cap-2 as a system invariant, bootstrap included (#77): operator
 * provisioning inserts an Active OWNER only while fewer than
 * OWNER_CAP Active OWNERs exist, under the same governance advisory
 * lock as lib/auth-flow.ts (separate first transaction statement,
 * insert second, so the count snapshot is taken after the lock
 * wait). Insert-only: an existing email is a safe skip, never an
 * overwrite/promotion. Params: id,name,email,passwordHash,
 * mustChangePassword.
 */
export const OWNER_CAP = 2
export const OWNER_GOVERNANCE_LOCK_SQL =
  "SELECT pg_advisory_xact_lock(hashtext('workbench-owner-governance'))"
export const BOOTSTRAP_OWNER_INSERT_SQL = `
INSERT INTO workbench_users (id, name, email, password_hash, role, status, must_change_password)
SELECT $1, $2, $3, $4, 'OWNER', 'Active', $5
WHERE (SELECT COUNT(*) FROM workbench_users
        WHERE role = 'OWNER' AND status = 'Active') < ${OWNER_CAP}
  AND NOT EXISTS (SELECT 1 FROM workbench_users
                   WHERE LOWER(email) = LOWER($3))
ON CONFLICT (LOWER(email)) DO NOTHING
RETURNING id`

/** Operator password policy for create-owner (#78 P2-4): same
 * 10-72-byte bound as signup/reset; bcrypt truncates past 72 bytes. */
export function validateBootstrapPassword(password) {
  if (typeof password !== "string" || password.length < 10 ||
      Buffer.byteLength(password, "utf8") > 72)
    return "OWNER_PASSWORD must be 10-72 characters (max 72 bytes)."
  return null
}

/**
 * First-owner-only insert for scripts/create-owner.mjs (#78 P2-4):
 * refuses once any Active OWNER exists, so the singular
 * operator-password path can never mint a second equal owner the
 * existing owner never hears about. Second owners go through
 * seed-owners (temporary password + forced reset) or the
 * countersigned governance flow. Params as BOOTSTRAP_OWNER_INSERT_SQL.
 */
export const BOOTSTRAP_FIRST_OWNER_INSERT_SQL = `
INSERT INTO workbench_users (id, name, email, password_hash, role, status, must_change_password)
SELECT $1, $2, $3, $4, 'OWNER', 'Active', $5
WHERE (SELECT COUNT(*) FROM workbench_users
        WHERE role = 'OWNER' AND status = 'Active') = 0
  AND NOT EXISTS (SELECT 1 FROM workbench_users
                   WHERE LOWER(email) = LOWER($3))
ON CONFLICT (LOWER(email)) DO NOTHING
RETURNING id`
