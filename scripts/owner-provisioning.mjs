import { randomBytes } from "node:crypto"

/**
 * Pure helpers for owner provisioning (unit-tested, no DB, no secrets).
 *
 * Contract: provisioning is insert-only and idempotent. An email that
 * already exists — including the pre-existing owner account — is a
 * safe conflict/skip: its password, role, and status are never reset,
 * overwritten, promoted, or silently rotated by a seed rerun. Recovery
 * or rotation of an existing account is a separate, explicit procedure.
 * Bootstrap authority is initial-state only and expires permanently
 * once any OWNER row or governance history exists (see
 * bootstrapExpiryGuardSql below); it is not a recovery path.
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

export const OWNER_CAP = 2
export const OWNER_GOVERNANCE_LOCK_SQL =
  "SELECT pg_advisory_xact_lock(hashtext('workbench-owner-governance'))"

/**
 * Bootstrap expiry guard (#79 successor; GPT 8288736148, Astra
 * 6585476541): operator bootstrap authority exists ONLY in the
 * initial state -- no OWNER row of any status (initial
 * provisioning has not happened) and no governance history at all
 * (no owner-change request, no owner audit row). Once either
 * exists, authority has expired permanently: a second owner, a
 * replacement after demotion/disablement, and any re-promotion
 * must go through the Option C governance flow (initiate -> 24h
 * cooling-off -> execute, durable audit, notify owners; demotion
 * additionally countersigned), never an operator script minting
 * an Active OWNER with a printed temporary password outside that
 * flow. The cap term additionally counts pending/in-flight
 * promotion reservations (pending/countersigned, expired-status
 * rows included, fail closed) against cap-2, so bootstrap can
 * never consume a slot a live governance request has reserved.
 * `batch` is the number of owners this statement would insert.
 * Evaluated in the insert statement itself, second after
 * OWNER_GOVERNANCE_LOCK_SQL in the same transaction (the lock
 * wait precedes the snapshot, as in lib/auth-flow.ts), so the
 * guard and the insert commit or refuse atomically -- there is
 * no check-then-insert race for a concurrent governance
 * transition or a second seed run to slip through.
 */
function bootstrapExpiryGuardSql(batch) {
  return `NOT EXISTS (SELECT 1 FROM workbench_users WHERE role = 'OWNER')
  AND NOT EXISTS (SELECT 1 FROM workbench_owner_change_requests)
  AND NOT EXISTS (SELECT 1 FROM workbench_owner_audit)
  AND (SELECT COUNT(*) FROM workbench_users
        WHERE role = 'OWNER' AND status = 'Active')
    + (SELECT COUNT(*) FROM workbench_owner_change_requests
        WHERE kind = 'promote' AND status IN ('pending', 'countersigned'))
    + ${batch} <= ${OWNER_CAP}`
}

/**
 * Initial-pair insert for scripts/seed-owners.mjs: creates 1 or 2
 * Active OWNERs (must_change_password forced) in ONE statement,
 * so the equal-owner pair is provisioned atomically from the
 * zero-owner, zero-history state and bootstrap then expires --
 * seeding one owner alone likewise expires it, and the second
 * owner must then arrive via governance promotion. All-or-
 * nothing: if any batch email already exists (any account) or
 * the expiry guard refuses, zero rows are inserted and existing
 * accounts are untouched; a refused attempt does not consume
 * bootstrap. Params per owner, in order: id,name,email,
 * passwordHash. Returns id,email per created owner.
 */
export function buildBootstrapOwnersInsertSql(count) {
  if (count !== 1 && count !== 2)
    throw new Error("Bootstrap seed creates 1 or 2 owners (cap-2).")
  const values = Array.from({ length: count }, (_, i) =>
    `(CAST($${i * 4 + 1} AS TEXT), CAST($${i * 4 + 2} AS TEXT), ` +
    `CAST($${i * 4 + 3} AS TEXT), CAST($${i * 4 + 4} AS TEXT))`).join(", ")
  const emails = Array.from({ length: count }, (_, i) => `LOWER($${i * 4 + 3})`)
  return `
INSERT INTO workbench_users (id, name, email, password_hash, role, status, must_change_password)
SELECT v.id, v.name, v.email, v.password_hash, 'OWNER', 'Active', TRUE
FROM (VALUES ${values}) AS v(id, name, email, password_hash)
WHERE ${bootstrapExpiryGuardSql(count)}
  AND NOT EXISTS (SELECT 1 FROM workbench_users
                   WHERE LOWER(email) IN (${emails.join(", ")}))${count === 2 ? `
  AND LOWER($3) <> LOWER($7)` : ""}
ON CONFLICT (LOWER(email)) DO NOTHING
RETURNING id, email`
}

/** Operator password policy for create-owner (#78 P2-4): same
 * 10-72-byte bound as signup/reset; bcrypt truncates past 72 bytes. */
export function validateBootstrapPassword(password) {
  if (typeof password !== "string" || password.length < 10 ||
      Buffer.byteLength(password, "utf8") > 72)
    return "OWNER_PASSWORD must be 10-72 characters (max 72 bytes)."
  return null
}

/**
 * First-owner-only insert for scripts/create-owner.mjs (#78 P2-4,
 * expiry guard #79 successor): the same bootstrap expiry as the
 * seed path -- refuses once any OWNER row (any status, so a
 * disabled/demoted vacancy cannot be refilled by an operator) or
 * any governance history exists, so the singular
 * operator-password path can never mint a second or replacement
 * equal owner the existing owner never hears about. Later owners
 * go through the governance flow only. Params:
 * id,name,email,passwordHash,mustChangePassword.
 */
export const BOOTSTRAP_FIRST_OWNER_INSERT_SQL = `
INSERT INTO workbench_users (id, name, email, password_hash, role, status, must_change_password)
SELECT $1, $2, $3, $4, 'OWNER', 'Active', $5
WHERE ${bootstrapExpiryGuardSql(1)}
  AND NOT EXISTS (SELECT 1 FROM workbench_users
                   WHERE LOWER(email) = LOWER($3))
ON CONFLICT (LOWER(email)) DO NOTHING
RETURNING id`
