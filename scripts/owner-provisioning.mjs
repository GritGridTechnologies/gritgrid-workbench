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
