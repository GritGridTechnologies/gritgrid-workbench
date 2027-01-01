import { createHmac, randomInt, timingSafeEqual } from "node:crypto"

/** Pure, unit-testable helpers for sign-up approval + email OTP. No secrets here. */

/** Unverified = signed up, email OTP not yet verified (not eligible for
 *  approval). Pending = PENDING_APPROVAL after email verification. */
export type AccountStatus = "Active" | "Pending" | "Rejected" | "Disabled" | "Unverified"

export const SIGNUP_GENERIC_MESSAGE =
  "If this email can be registered, a verification code has been emailed. Enter it to verify your email; your account then stays pending owner approval and cannot access the dashboard until approved."
export const SIGNUP_VERIFIED_MESSAGE =
  "Email verified. Your account is now pending owner approval. You cannot access the dashboard until an owner approves it; you will be emailed once a decision is made, then sign in with the password you chose."

/** Persisted OTP purpose discriminator (migration 0003). */
export type OtpPurpose = "LOGIN" | "SIGNUP_VERIFY"
export function isOtpPurpose(v: unknown): v is OtpPurpose { return v === "LOGIN" || v === "SIGNUP_VERIFY" }
/** Account state required to consume an OTP of each purpose, re-checked
 *  at consumption so state changes after issuance cannot cross purposes. */
export function otpPurposeEligible(purpose: OtpPurpose, status: string): boolean {
  return purpose === "LOGIN" ? status === "Active" : status === "Unverified"
}

export const PASSWORD_MIN_LENGTH = 10
export const PASSWORD_MAX_BYTES = 72

export function canLogin(status: string): boolean {
  return status === "Active"
}

export function validateSignup(name: string, email: string, password: string): string | null {
  if (!name.trim() || name.trim().length > 120) return "Enter your name."
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || email.trim().length > 254)
    return "Enter a valid email address."
  // bcrypt truncates past 72 bytes; reject longer instead of silently weakening.
  if (password.length < PASSWORD_MIN_LENGTH || Buffer.byteLength(password, "utf8") > PASSWORD_MAX_BYTES)
    return "Password must be 10-72 characters."
  return null
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url")
}

/** Signed approval token: payload.signature, HMAC-SHA256. Single-use is enforced in DB. */
export function signApprovalToken(
  payload: { userId: string; action: "approve" | "reject"; nonce: string; exp: number },
  secret: string,
): string {
  const body = b64url(Buffer.from(JSON.stringify(payload), "utf8"))
  const sig = b64url(createHmac("sha256", secret).update(body).digest())
  return `${body}.${sig}`
}

export function verifyApprovalToken(
  token: string,
  secret: string,
  nowMs: number = Date.now(),
): { userId: string; action: "approve" | "reject"; nonce: string; exp: number } | null {
  const [body, sig, extra] = token.split(".")
  if (!body || !sig || extra !== undefined || !secret) return null
  const expected = createHmac("sha256", secret).update(body).digest()
  let given: Buffer
  try {
    given = Buffer.from(sig, "base64url")
  } catch {
    return null
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"))
    if (
      typeof payload.userId !== "string" ||
      (payload.action !== "approve" && payload.action !== "reject") ||
      typeof payload.nonce !== "string" ||
      typeof payload.exp !== "number" ||
      payload.exp <= nowMs
    )
      return null
    return payload
  } catch {
    return null
  }
}

export const OTP_TTL_MS = 10 * 60 * 1000
export const OTP_MAX_ATTEMPTS = 5
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000
export const OTP_MAX_RESENDS = 3

export function generateOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0")
}

/**
 * OTPs are stored only as HMAC-SHA256 keyed by the server secret, so a
 * database leak alone cannot brute-force the 6-digit space offline.
 */
export function hashOtp(challengeId: string, code: string, secret: string): string {
  return createHmac("sha256", secret).update(`otp:${challengeId}:${code}`).digest("hex")
}

export function otpMatches(challengeId: string, code: string, storedHash: string, secret: string): boolean {
  if (!secret) return false
  const given = Buffer.from(hashOtp(challengeId, code, secret), "hex")
  const expected = Buffer.from(storedHash, "hex")
  return given.length === expected.length && timingSafeEqual(given, expected)
}

export type OtpState = {
  expiresAtMs: number
  attempts: number
  consumed: boolean
}

export function otpRejection(state: OtpState, nowMs: number = Date.now()): string | null {
  if (state.consumed) return "This code was already used. Sign in again."
  if (state.expiresAtMs <= nowMs) return "This code has expired. Sign in again."
  if (state.attempts >= OTP_MAX_ATTEMPTS) return "Too many attempts. Sign in again."
  return null
}

/** Basic in-memory fixed-window rate limiter (per server instance). */
const buckets = new Map<string, { count: number; resetAt: number }>()
export function rateLimited(key: string, limit: number, windowMs: number, nowMs: number = Date.now()): boolean {
  if (buckets.size > 10_000) {
    for (const [k, v] of buckets) if (v.resetAt <= nowMs) buckets.delete(k)
  }
  const bucket = buckets.get(key)
  if (!bucket || bucket.resetAt <= nowMs) {
    buckets.set(key, { count: 1, resetAt: nowMs + windowMs })
    return false
  }
  bucket.count += 1
  return bucket.count > limit
}

/**
 * Client IP for rate limiting. On Vercel, `x-vercel-forwarded-for` and
 * `x-real-ip` are set by the platform edge and overwrite client-supplied
 * values, so they are trusted; a raw client `x-forwarded-for` is NOT
 * trusted (spoofable off-platform). Unknown collapses to one bucket.
 */
export function clientIp(headers: { get(name: string): string | null }): string {
  const vercel = headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim()
  if (vercel) return vercel
  const real = headers.get("x-real-ip")?.trim()
  if (real) return real
  return "unknown"
}

/** Strip CR/LF/control chars so a signup name cannot inject email headers/body lines. */
export function sanitizeDisplayName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120)
}

/** CSRF defence-in-depth: if Origin is present it must match Host. */
export function originAllowed(headers: { get(name: string): string | null }): boolean {
  const origin = headers.get("origin")
  if (!origin) return true
  const host = headers.get("host")
  try {
    return Boolean(host) && new URL(origin).host === host
  } catch {
    return false
  }
}

export const PASSWORD_RESET_TTL_MS = 15 * 60 * 1000

/** Permanent-password policy: same minimum as signup (owner decision 2026-12-26). */
export function validateNewPassword(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH || Buffer.byteLength(password, "utf8") > PASSWORD_MAX_BYTES)
    return "New password must be 10-72 characters."
  return null
}

/**
 * Persisted purpose discriminator for workbench_password_resets rows
 * (migration 0002_password_reset_purpose). A token minted for one
 * purpose can never be consumed by the other flow, even if the
 * account state changes between issuance and consumption:
 * - FORCED_FIRST_LOGIN: issued only after temporary password + OTP;
 *   consumable only while the account is Active and still flagged
 *   must_change_password.
 * - FORGOT_PASSWORD: emailed link issued only to an eligible Active
 *   account (not in forced change); consumable only while the
 *   account is still Active and not in forced change.
 */
export type PasswordResetPurpose = "FORCED_FIRST_LOGIN" | "FORGOT_PASSWORD"
export const PASSWORD_RESET_PURPOSES: readonly PasswordResetPurpose[] = [
  "FORCED_FIRST_LOGIN",
  "FORGOT_PASSWORD",
]
export function isPasswordResetPurpose(value: unknown): value is PasswordResetPurpose {
  return value === "FORCED_FIRST_LOGIN" || value === "FORGOT_PASSWORD"
}

export type PasswordResetState = {
  expiresAtMs: number
  used: boolean
  mustChangePassword: boolean
  status: string
  /** Purpose persisted on the token row at issuance. */
  purpose: string
  /** Purpose of the flow attempting consumption. */
  expectedPurpose: PasswordResetPurpose
}

/**
 * Pure gate for consuming a reset challenge. Cross-purpose tokens are
 * rejected, and the account state is re-checked at consumption time
 * (not just at issuance), so a state change after issuance — e.g. a
 * forgot-password token whose account entered forced change, or a
 * forced token whose flag was cleared — cannot be consumed.
 * Non-Active accounts never reset.
 */
export function passwordResetRejection(state: PasswordResetState, nowMs: number = Date.now()): string | null {
  if (state.used) return "This password-change link was already used. Sign in again."
  if (state.expiresAtMs <= nowMs) return "This password-change step expired. Sign in again."
  if (state.purpose !== state.expectedPurpose)
    return "This password-change step is not valid for this flow. Sign in again."
  if (state.status !== "Active")
    return "Password change is not available for this account. Sign in again."
  if (state.expectedPurpose === "FORCED_FIRST_LOGIN" && !state.mustChangePassword)
    return "Password change is not required for this account. Sign in again."
  if (state.expectedPurpose === "FORGOT_PASSWORD" && state.mustChangePassword)
    return "Password change is not available for this account. Sign in again."
  return null
}

/** Forgot-password email only for Active accounts not in forced-change:
 *  a temporary-password account must finish temp+OTP first, so the
 *  emailed link can never bypass that gate. Generic response either way. */
export function forgotPasswordEligible(account: { status: string; mustChangePassword: boolean } | null | undefined): boolean {
  return Boolean(account && account.status === "Active" && !account.mustChangePassword)
}

export const FORGOT_PASSWORD_GENERIC_MESSAGE =
  "If an active account exists for that email, a password-reset link has been sent. It expires in 15 minutes."

/**
 * Second-owner promotion (pure decision + the single SQL statement that
 * executes it; lib/auth-server.ts runs the statement, tests run the exact
 * same statement against PGlite with the real migrations).
 *
 * Authority model: promotion is NEVER self-service, NEVER email-token
 * based, and never mints a temporary password. The only caller is the
 * OWNER-session-gated pending-approvals route, and the SQL re-verifies
 * the actor row in the database (Active OWNER, not in forced password
 * change) inside the same statement, so a stale or forged in-process
 * actor object cannot promote anyone.
 *
 * Eligible targets, decided atomically in one UPDATE:
 *   - Pending (email-verified, awaiting approval) -> Active + OWNER
 *   - Active MANAGER/EMPLOYEE -> OWNER (status unchanged)
 *   - Active OWNER -> idempotent no-op success (already-owner)
 * Everything else fails closed: Rejected, Disabled, Unverified,
 * unknown role/status, a missing target, a non-owner actor, and any
 * target still in forced first-login password change (they must set
 * their own password before receiving owner authority; promotion never
 * clears must_change_password).
 *
 * Session decision: getSession() reads the role fresh from the DB on
 * every request, so a promoted account's existing sessions would gain
 * OWNER instantly. That is deliberately NOT left to happen silently:
 * the same statement revokes the target's sessions and invalidates
 * outstanding approval tokens, login/signup OTPs and password-reset
 * tokens, so the new owner signs in again (password + emailed OTP)
 * and no pre-activation session row can become valid on activation.
 * The idempotent already-owner path revokes nothing.
 *
 * Audit decision: there is no audit table in the auth schema and this
 * slice adds no migration, so auth-server emits one structured log
 * event per attempt (actor id, target id, from-role/from-status,
 * outcome, revocation counts; no email/name). A durable, queryable
 * audit record needs a schema migration and is a separate,
 * owner-approved slice — log-only audit is an explicit residual.
 */
export type OwnerPromotionActor = { id: string; role: string; status: string }
export type OwnerPromotionTarget = {
  id: string
  role: string
  status: string
  mustChangePassword: boolean
}
export type OwnerPromotionDecision =
  | { kind: "promote"; fromRole: string; fromStatus: string }
  | { kind: "already-owner" }
  | {
      kind: "denied"
      reason:
        | "actor-not-owner"
        | "target-not-found"
        | "target-ineligible"
        | "target-must-change-password"
    }

const PROMOTABLE_ROLES: ReadonlySet<string> = new Set(["OWNER", "MANAGER", "EMPLOYEE"])

export function ownerPromotionDecision(
  actor: OwnerPromotionActor,
  target: OwnerPromotionTarget | null | undefined,
): OwnerPromotionDecision {
  if (!actor || actor.role !== "OWNER" || actor.status !== "Active")
    return { kind: "denied", reason: "actor-not-owner" }
  if (!target) return { kind: "denied", reason: "target-not-found" }
  if (target.status === "Active" && target.role === "OWNER") return { kind: "already-owner" }
  if (target.mustChangePassword)
    return { kind: "denied", reason: "target-must-change-password" }
  const eligible =
    PROMOTABLE_ROLES.has(target.role) &&
    (target.status === "Pending" ||
      (target.status === "Active" && target.role !== "OWNER"))
  if (!eligible) return { kind: "denied", reason: "target-ineligible" }
  // An Active OWNER actor can only be their own target in the
  // already-owner case above; anything else claiming the actor's id is
  // an inconsistent snapshot and fails closed.
  if (target.id === actor.id) return { kind: "denied", reason: "target-ineligible" }
  return { kind: "promote", fromRole: target.role, fromStatus: target.status }
}

/**
 * One statement, parameters $1 = actor user id, $2 = target user id.
 * Actor authority, target eligibility, the role/status transition and
 * session/token revocation all commit or fail together. The target row
 * is locked (FOR UPDATE) so a concurrent approve/reject/promote of the
 * same account serializes instead of interleaving.
 */
export const OWNER_PROMOTION_SQL = `
WITH actor AS (
  SELECT id FROM workbench_users
  WHERE id = $1 AND role = 'OWNER' AND status = 'Active'
    AND must_change_password = FALSE
),
target AS (
  SELECT id, name, email, role AS from_role, status AS from_status,
         must_change_password
  FROM workbench_users WHERE id = $2 FOR UPDATE
),
promoted AS (
  UPDATE workbench_users u
  SET role = 'OWNER', status = 'Active', updated_at = NOW()
  FROM target t, actor a
  WHERE u.id = t.id AND t.id <> a.id
    AND t.must_change_password = FALSE
    AND t.from_role IN ('OWNER', 'MANAGER', 'EMPLOYEE')
    AND (t.from_status = 'Pending'
         OR (t.from_status = 'Active' AND t.from_role <> 'OWNER'))
  RETURNING u.id
),
revoked_sessions AS (
  DELETE FROM workbench_sessions
  WHERE user_id IN (SELECT id FROM promoted) RETURNING id
),
invalidated_approval_tokens AS (
  UPDATE workbench_approval_tokens SET used_at = NOW()
  WHERE user_id IN (SELECT id FROM promoted) AND used_at IS NULL
  RETURNING nonce
),
consumed_otps AS (
  UPDATE workbench_login_otps SET consumed_at = NOW()
  WHERE user_id IN (SELECT id FROM promoted) AND consumed_at IS NULL
  RETURNING id
),
invalidated_resets AS (
  UPDATE workbench_password_resets SET used_at = NOW()
  WHERE user_id IN (SELECT id FROM promoted) AND used_at IS NULL
  RETURNING id
)
SELECT
  EXISTS (SELECT 1 FROM actor) AS actor_is_owner,
  t.id AS target_id, t.name AS target_name, t.email AS target_email,
  t.from_role, t.from_status, t.must_change_password,
  EXISTS (SELECT 1 FROM promoted) AS promoted,
  (SELECT COUNT(*)::int FROM revoked_sessions) AS revoked_sessions,
  (SELECT COUNT(*)::int FROM invalidated_approval_tokens) AS invalidated_approval_tokens,
  (SELECT COUNT(*)::int FROM consumed_otps) AS consumed_otps,
  (SELECT COUNT(*)::int FROM invalidated_resets) AS invalidated_resets
FROM (SELECT 1) AS one LEFT JOIN target t ON TRUE`

/** Q1 guarded completions: snapshot role must still match at
 * completion, under FOR SHARE conflicting with promotion FOR UPDATE.
 * Promotion-first => no row (abort); completion-first => promotion
 * then revokes the artefact. Params: sessionId,userId,tokenHash,expiresAt,role. */
export const SESSION_ISSUE_SQL = `
INSERT INTO workbench_sessions (id, user_id, token_hash, expires_at)
SELECT $1, u.id, $3, $4 FROM workbench_users u
WHERE u.id = $2 AND u.role = $5 AND u.status = 'Active'
  AND u.must_change_password = FALSE
FOR SHARE OF u
RETURNING id`

/** Params: passwordHash,userId,mustChangePassword,role.
 *  Q1f: session/OTP/reset cleanup is folded into this statement and
 *  gated on the guarded update, so a stale completion (promotion
 *  first) deletes no fresh OWNER artefacts. */
export const PASSWORD_RESET_COMPLETION_SQL = `
WITH updated AS (
  UPDATE workbench_users
  SET password_hash = $1, must_change_password = FALSE, updated_at = NOW()
  WHERE id = $2 AND status = 'Active'
    AND must_change_password = $3 AND role = $4
  RETURNING id
),
deleted_sessions AS (
  DELETE FROM workbench_sessions
  WHERE user_id IN (SELECT id FROM updated) RETURNING id
),
consumed_otps AS (
  UPDATE workbench_login_otps SET consumed_at = NOW()
  WHERE user_id IN (SELECT id FROM updated) AND consumed_at IS NULL
  RETURNING id
),
invalidated_resets AS (
  UPDATE workbench_password_resets SET used_at = NOW()
  WHERE user_id IN (SELECT id FROM updated) AND used_at IS NULL
  RETURNING id
)
SELECT id FROM updated`

export type OwnerPromotionRow = {
  actor_is_owner: boolean
  target_id: string | null
  target_name: string | null
  target_email: string | null
  from_role: string | null
  from_status: string | null
  must_change_password: boolean | null
  promoted: boolean
  revoked_sessions: number
  invalidated_approval_tokens: number
  consumed_otps: number
  invalidated_resets: number
}

/** Map the executed statement's row back to the pure decision, so the
 *  server and the tests classify outcomes identically. */
export function ownerPromotionOutcome(
  actorId: string,
  row: OwnerPromotionRow,
): OwnerPromotionDecision {
  if (!row.actor_is_owner) return { kind: "denied", reason: "actor-not-owner" }
  if (row.promoted)
    return { kind: "promote", fromRole: row.from_role ?? "", fromStatus: row.from_status ?? "" }
  return ownerPromotionDecision(
    { id: actorId, role: "OWNER", status: "Active" },
    row.target_id
      ? {
          id: row.target_id,
          role: row.from_role ?? "",
          status: row.from_status ?? "",
          mustChangePassword: row.must_change_password === true,
        }
      : null,
  )
}

/**
 * Q1c-Q1f promotion-race residuals: artefact minting, stale
 * invalidation and reset cleanup are single guarded statements, not
 * read-then-write sequences. Each mint re-checks the snapshot
 * role/status/must-change under FOR SHARE (conflicting with
 * promotion's FOR UPDATE) and folds prior-artefact invalidation into
 * the same statement gated on that guard, so:
 * - Q1c: beginLogin / requestPasswordReset / forced-reset / signup
 *   minting after a promotion commits matches no guard row, mints
 *   nothing and invalidates nothing (promotion-first aborts);
 *   mint-first artefacts are revoked by the promotion statement.
 * - Q1d: approval tokens mint only while the account is still
 *   Pending; a Pending -> OWNER promotion first means no 7-day
 *   approval token is created for an already-decided account.
 * - Q1e: a stale flow cannot clobber fresh post-promotion artefacts,
 *   because its invalidation is gated on the same stale snapshot.
 * - Q1f: password-reset completion cleanup (sessions/OTPs/resets)
 *   runs inside the guarded completion statement gated on the
 *   updated row, so a stale completion deletes nothing; there is no
 *   unconditional by-user_id cleanup after the guarded UPDATE.
 * Q2 is NOT changed here: full-OWNER equality, chain minting,
 * log-only audit and no demotion/step-up remain disposition-only,
 * pending GPT/owner ratification. No migration.
 */

/** Params: id,userId,challengeHash,codeHash,expiresAt,snapshotRole. */
export const LOGIN_OTP_MINT_SQL = `
WITH guard AS (
  SELECT id FROM workbench_users
  WHERE id = $2 AND role = $6 AND status = 'Active'
  FOR SHARE
),
invalidated AS (
  UPDATE workbench_login_otps SET consumed_at = NOW()
  WHERE user_id IN (SELECT id FROM guard)
    AND purpose = 'LOGIN' AND consumed_at IS NULL
  RETURNING id
)
INSERT INTO workbench_login_otps (id, user_id, challenge_hash, code_hash, purpose, expires_at)
SELECT $1, guard.id, $3, $4, 'LOGIN', $5 FROM guard
RETURNING id`

/** Params: id,userId,challengeHash,codeHash,expiresAt. */
export const SIGNUP_OTP_MINT_SQL = `
WITH guard AS (
  SELECT id FROM workbench_users
  WHERE id = $2 AND status = 'Unverified'
  FOR SHARE
),
invalidated AS (
  UPDATE workbench_login_otps SET consumed_at = NOW()
  WHERE user_id IN (SELECT id FROM guard)
    AND purpose = 'SIGNUP_VERIFY' AND consumed_at IS NULL
  RETURNING id
)
INSERT INTO workbench_login_otps (id, user_id, challenge_hash, code_hash, purpose, expires_at)
SELECT $1, guard.id, $3, $4, 'SIGNUP_VERIFY', $5 FROM guard
RETURNING id`

/** Params: id,userId,tokenHash,expiresAt,snapshotRole. */
export const FORGOT_RESET_MINT_SQL = `
WITH guard AS (
  SELECT id FROM workbench_users
  WHERE id = $2 AND role = $5 AND status = 'Active'
    AND must_change_password = FALSE
  FOR SHARE
),
invalidated AS (
  UPDATE workbench_password_resets SET used_at = NOW()
  WHERE user_id IN (SELECT id FROM guard)
    AND purpose = 'FORGOT_PASSWORD' AND used_at IS NULL
  RETURNING id
)
INSERT INTO workbench_password_resets (id, user_id, token_hash, purpose, expires_at)
SELECT $1, guard.id, $3, 'FORGOT_PASSWORD', $4 FROM guard
RETURNING id`

/** Params: id,userId,tokenHash,expiresAt,snapshotRole. */
export const FORCED_RESET_MINT_SQL = `
WITH guard AS (
  SELECT id FROM workbench_users
  WHERE id = $2 AND role = $5 AND status = 'Active'
    AND must_change_password = TRUE
  FOR SHARE
),
invalidated AS (
  UPDATE workbench_password_resets SET used_at = NOW()
  WHERE user_id IN (SELECT id FROM guard)
    AND purpose = 'FORCED_FIRST_LOGIN' AND used_at IS NULL
  RETURNING id
)
INSERT INTO workbench_password_resets (id, user_id, token_hash, purpose, expires_at)
SELECT $1, guard.id, $3, 'FORCED_FIRST_LOGIN', $4 FROM guard
RETURNING id`

/** Params: nonce,userId,action,expiresAt. Pending-only (Q1d). */
export const APPROVAL_TOKEN_MINT_SQL = `
INSERT INTO workbench_approval_tokens (nonce, user_id, action, expires_at)
SELECT $1, u.id, $3, $4 FROM workbench_users u
WHERE u.id = $2 AND u.status = 'Pending'
FOR SHARE OF u
RETURNING nonce`

/** Params: userId,newStatus. Decision + approval-token invalidation
 *  in one statement gated on the Pending transition (Q1e). */
export const DECISION_APPLY_SQL = `
WITH decided AS (
  UPDATE workbench_users SET status = $2, updated_at = NOW()
  WHERE id = $1 AND status = 'Pending'
  RETURNING id, email, name
),
invalidated AS (
  UPDATE workbench_approval_tokens SET used_at = NOW()
  WHERE user_id IN (SELECT id FROM decided) AND used_at IS NULL
  RETURNING nonce
)
SELECT email, name FROM decided`
