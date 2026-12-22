import "server-only"

import { neon } from "@neondatabase/serverless"
import bcrypt from "bcryptjs"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { cookies } from "next/headers"
import type { Role } from "./types"
import type { AuthSession, AuthUser } from "./auth-types"
import {
  canLogin, generateOtp, hashOtp, otpMatches, sanitizeDisplayName, signApprovalToken,
  verifyApprovalToken, OTP_MAX_ATTEMPTS, OTP_MAX_RESENDS, OTP_TTL_MS,
  OTP_RESEND_COOLDOWN_MS, PASSWORD_RESET_TTL_MS, passwordResetRejection,
  validateNewPassword, type AccountStatus,
} from "./auth-flow"
import { baseUrl, emailConfigured, emailMessages, ownerEmail, sendEmail } from "./email"

export const SESSION_COOKIE = "gg_session"
export const SESSION_TTL_SECONDS = 60 * 60 * 8

type UserRow = {
  id: string
  name: string
  email: string
  role: Role
  status: AccountStatus
}

let schemaPromise: Promise<void> | null = null

function database() {
  const url = process.env.DATABASE_URL?.trim()
  if (!url) throw new Error("DATABASE_URL is not configured")
  return neon(url)
}

export function ensureAuthSchema() {
  if (!schemaPromise) {
    const sql = database()
    schemaPromise = (async () => {
      await sql`CREATE TABLE IF NOT EXISTS workbench_users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('OWNER', 'MANAGER', 'EMPLOYEE')),
        status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Disabled', 'Pending', 'Rejected')),
        must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_login_at TIMESTAMPTZ
      )`
      await sql`CREATE UNIQUE INDEX IF NOT EXISTS workbench_users_email_lower_idx ON workbench_users (LOWER(email))`
      // Forced first-login password change for provisioned owners.
      // Existing rows default FALSE, so the current owner is untouched.
      await sql`ALTER TABLE workbench_users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE`
      await sql`CREATE TABLE IF NOT EXISTS workbench_password_resets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES workbench_users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`
      await sql`CREATE TABLE IF NOT EXISTS workbench_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES workbench_users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`
      await sql`CREATE INDEX IF NOT EXISTS workbench_sessions_user_idx ON workbench_sessions (user_id)`
      await sql`CREATE INDEX IF NOT EXISTS workbench_sessions_expiry_idx ON workbench_sessions (expires_at)`
      // Widen status check on pre-existing tables (Pending/Rejected for
      // sign-up approval). Race-safe on concurrent cold starts.
      await sql`DO $$ BEGIN
        ALTER TABLE workbench_users DROP CONSTRAINT IF EXISTS workbench_users_status_check;
        ALTER TABLE workbench_users ADD CONSTRAINT workbench_users_status_check CHECK (status IN ('Active', 'Disabled', 'Pending', 'Rejected'));
      EXCEPTION WHEN duplicate_object THEN NULL; END $$`
      await sql`CREATE TABLE IF NOT EXISTS workbench_approval_tokens (
        nonce TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES workbench_users(id) ON DELETE CASCADE,
        action TEXT NOT NULL CHECK (action IN ('approve', 'reject')),
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`
      await sql`CREATE TABLE IF NOT EXISTS workbench_login_otps (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES workbench_users(id) ON DELETE CASCADE,
        challenge_hash TEXT NOT NULL UNIQUE,
        code_hash TEXT NOT NULL,
        attempts INT NOT NULL DEFAULT 0,
        resends INT NOT NULL DEFAULT 0,
        expires_at TIMESTAMPTZ NOT NULL,
        last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        consumed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`
      await sql`ALTER TABLE workbench_login_otps ADD COLUMN IF NOT EXISTS resends INT NOT NULL DEFAULT 0`
      // DB-backed rate limits (shared across serverless instances).
      // Keys are stored only as SHA-256 hashes (they embed IP/email).
      await sql`CREATE TABLE IF NOT EXISTS workbench_rate_limits (
        key_hash TEXT PRIMARY KEY,
        window_start TIMESTAMPTZ NOT NULL,
        count INT NOT NULL DEFAULT 0
      )`
    })().catch((error) => {
      schemaPromise = null
      throw error
    })
  }
  return schemaPromise
}

function toUser(row: UserRow): AuthUser {
  return { id: row.id, name: row.name, email: row.email, role: row.role, status: row.status }
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex")
}

function authSecret(): string | null {
  const secret = process.env.WORKBENCH_AUTH_SECRET?.trim()
  return secret && secret.length >= 32 ? secret : null
}

// Precomputed bcrypt hash so unknown/inactive accounts cost the same
// password-compare work as real ones (enumeration timing, M3).
const DUMMY_PASSWORD_HASH = "$2a$12$C6UzMDM.H6dfI/f/IKcEeO7ZBJkVqJzJzJzJzJzJzJzJzJzJzJzJzJz"

/** Atomic DB-backed fixed-window rate limit; true when over the limit. */
export async function dbRateLimited(key: string, limit: number, windowSeconds: number): Promise<boolean> {
  await ensureAuthSchema()
  const sql = database()
  const keyHash = hashToken(`ratelimit:${key}`)
  const rows = (await sql`INSERT INTO workbench_rate_limits (key_hash, window_start, count)
    VALUES (${keyHash}, NOW(), 1)
    ON CONFLICT (key_hash) DO UPDATE SET
      count = CASE WHEN workbench_rate_limits.window_start <= NOW() - make_interval(secs => ${windowSeconds})
                   THEN 1 ELSE workbench_rate_limits.count + 1 END,
      window_start = CASE WHEN workbench_rate_limits.window_start <= NOW() - make_interval(secs => ${windowSeconds})
                   THEN NOW() ELSE workbench_rate_limits.window_start END
    RETURNING count`) as Array<{ count: number }>
  return (rows[0]?.count ?? 0) > limit
}

function cookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  }
}

async function issueSession(row: UserRow) {
  const sql = database()
  const token = randomBytes(32).toString("base64url")
  const sessionId = randomUUID()
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000)
  await sql`INSERT INTO workbench_sessions (id, user_id, token_hash, expires_at) VALUES (${sessionId}, ${row.id}, ${hashToken(token)}, ${expiresAt})`
  await sql`UPDATE workbench_users SET last_login_at = NOW(), updated_at = NOW() WHERE id = ${row.id}`
  const cookieStore = await cookies()
  cookieStore.set(SESSION_COOKIE, token, cookieOptions())
  return { user: toUser(row), expiresAt: expiresAt.toISOString() } satisfies AuthSession
}

async function findUserByEmail(email: string) {
  await ensureAuthSchema()
  const sql = database()
  const rows = (await sql`SELECT id, name, email, password_hash, role, status, must_change_password FROM workbench_users WHERE LOWER(email) = LOWER(${email.trim()}) LIMIT 1`) as Array<UserRow & { password_hash: string; must_change_password: boolean }>
  return rows[0] ?? null
}

/**
 * Step 1 of login: verify password for an Active account, then email a
 * 6-digit OTP. No session is issued here. Pending/Rejected/Disabled and
 * unknown accounts get the same generic error.
 */
export async function beginLogin(email: string, password: string) {
  const row = await findUserByEmail(email)
  // Always run bcrypt (dummy hash for unknown accounts) and only then check
  // status, so timing/response do not reveal existence or account state.
  const passwordOk = await bcrypt.compare(password, row?.password_hash ?? DUMMY_PASSWORD_HASH)
  if (!row || !passwordOk || !canLogin(row.status)) {
    throw new Error("Invalid email or password")
  }
  const secret = authSecret()
  if (!emailConfigured() || !secret) {
    // Fail closed, but with the same generic error so a correct password is
    // not distinguishable from a wrong one (M3). Detail is logged only.
    console.error(JSON.stringify({ event: "workbench-auth-config", reason: !secret ? "auth-secret-missing-or-weak" : "email-not-configured" }))
    throw new Error("Invalid email or password")
  }
  const sql = database()
  // A fresh login invalidates every earlier outstanding challenge (M1).
  await sql`UPDATE workbench_login_otps SET consumed_at = NOW() WHERE user_id = ${row.id} AND consumed_at IS NULL`
  const challengeId = randomUUID()
  const challenge = randomBytes(32).toString("base64url")
  const code = generateOtp()
  const expiresAt = new Date(Date.now() + OTP_TTL_MS)
  await sql`INSERT INTO workbench_login_otps (id, user_id, challenge_hash, code_hash, expires_at) VALUES (${challengeId}, ${row.id}, ${hashToken(challenge)}, ${hashOtp(challengeId, code, secret)}, ${expiresAt})`
  const msg = emailMessages.otp(code)
  const result = await sendEmail("otp", row.email, msg.subject, msg.text)
  if (!result.sent) {
    await sql`UPDATE workbench_login_otps SET consumed_at = NOW() WHERE id = ${challengeId}`
    throw new Error("Could not send the verification email. Try again shortly.")
  }
  return { otpRequired: true as const, challenge }
}

export async function resendOtp(challenge: string) {
  await ensureAuthSchema()
  const secret = authSecret()
  if (!secret) throw new Error("Sign in again to get a new code.")
  const sql = database()
  // Atomically claim the resend slot: only a live (unconsumed, unexpired)
  // challenge under the resend cap and past cooldown can claim, exactly
  // once per cooldown even under concurrency. Attempts are NOT reset and
  // expiry is NOT extended, so resends cannot mint fresh guess batches.
  const claimed = (await sql`UPDATE workbench_login_otps o SET last_sent_at = NOW(), resends = resends + 1
    FROM workbench_users u
    WHERE o.user_id = u.id AND o.challenge_hash = ${hashToken(challenge)}
      AND o.consumed_at IS NULL AND o.expires_at > NOW() AND u.status = 'Active'
      AND o.resends < ${OTP_MAX_RESENDS}
      AND o.last_sent_at <= NOW() - make_interval(secs => ${OTP_RESEND_COOLDOWN_MS / 1000})
    RETURNING o.id, u.email`) as Array<{ id: string; email: string }>
  const row = claimed[0]
  if (!row) throw new Error("Please wait a minute before requesting another code, or sign in again.")
  const code = generateOtp()
  const msg = emailMessages.otp(code)
  const result = await sendEmail("otp", row.email, msg.subject, msg.text)
  if (!result.sent) {
    // Old code stays valid (hash untouched); only the cooldown was consumed.
    throw new Error("Could not send the verification email. Your previous code still works.")
  }
  // Rotate only after successful send, and only if still unconsumed.
  await sql`UPDATE workbench_login_otps SET code_hash = ${hashOtp(row.id, code, secret)} WHERE id = ${row.id} AND consumed_at IS NULL`
  return { otpRequired: true as const }
}

/** Step 2 of login: verify OTP, then issue the session + login notification. */
export async function verifyOtpAndLogin(challenge: string, code: string) {
  await ensureAuthSchema()
  const secret = authSecret()
  if (!secret) throw new Error("Invalid or expired code. Sign in again.")
  const sql = database()
  // Atomically count this attempt against a live challenge; concurrent
  // guesses cannot exceed the cap because the increment+guard is one UPDATE.
  const rows = (await sql`UPDATE workbench_login_otps o SET attempts = attempts + 1
    FROM workbench_users u
    WHERE o.user_id = u.id AND o.challenge_hash = ${hashToken(challenge)}
      AND o.consumed_at IS NULL AND o.expires_at > NOW() AND o.attempts < ${OTP_MAX_ATTEMPTS}
      AND u.status = 'Active'
    RETURNING o.id, o.code_hash, u.id AS user_id, u.name, u.email, u.role, u.status, u.must_change_password`) as Array<{ id: string; code_hash: string; user_id: string; name: string; email: string; role: Role; status: AccountStatus; must_change_password: boolean }>
  const row = rows[0]
  if (!row) throw new Error("Invalid or expired code. Sign in again.")
  if (!otpMatches(row.id, code.trim(), row.code_hash, secret)) {
    throw new Error("Invalid code. Check the email and try again.")
  }
  // Single-use claim: exactly one concurrent correct code can consume.
  const consumed = (await sql`UPDATE workbench_login_otps SET consumed_at = NOW() WHERE id = ${row.id} AND consumed_at IS NULL RETURNING id`) as unknown[]
  if (consumed.length === 0) throw new Error("This code was already used. Sign in again.")
  if (row.must_change_password) {
    // Forced reset: no session until the owner replaces the temporary
    // password. Single-use, short-lived reset challenge (hash at rest).
    await sql`UPDATE workbench_password_resets SET used_at = NOW() WHERE user_id = ${row.user_id} AND used_at IS NULL`
    const resetToken = randomBytes(32).toString("base64url")
    await sql`INSERT INTO workbench_password_resets (id, user_id, token_hash, expires_at) VALUES (${randomUUID()}, ${row.user_id}, ${hashToken(resetToken)}, ${new Date(Date.now() + PASSWORD_RESET_TTL_MS)})`
    return { passwordChangeRequired: true as const, resetChallenge: resetToken }
  }
  const session = await issueSession({ id: row.user_id, name: row.name, email: row.email, role: row.role, status: row.status })
  const msg = emailMessages.loginNotification(new Date().toISOString())
  void sendEmail("login-notification", row.email, msg.subject, msg.text)
  return session
}

/** Public sign-up: creates a Pending EMPLOYEE; caller returns a generic message. */
export async function signUp(name: string, email: string, password: string): Promise<void> {
  await ensureAuthSchema()
  const sql = database()
  // Hash first, always: existing-email and new-email paths do the same
  // expensive work, and the insert itself is conflict-safe (M3).
  const passwordHash = await hashPassword(password)
  const id = `USR-${randomUUID()}`
  const cleanName = sanitizeDisplayName(name)
  const inserted = (await sql`INSERT INTO workbench_users (id, name, email, password_hash, role, status)
    VALUES (${id}, ${cleanName}, ${email.trim().toLowerCase()}, ${passwordHash}, 'EMPLOYEE', 'Pending')
    ON CONFLICT (LOWER(email)) DO NOTHING RETURNING id`) as unknown[]
  if (inserted.length === 0) return // already exists; stay generic upstream
  await notifyOwnerOfSignup({ id, name: cleanName, email: email.trim().toLowerCase() })
}

async function notifyOwnerOfSignup(user: { id: string; name: string; email: string }) {
  const owner = ownerEmail()
  const secret = authSecret()
  if (!owner) {
    console.error(JSON.stringify({ event: "workbench-auth-config", reason: "owner-email-missing" }))
    return
  }
  let links = "Open the Workbench pending-approvals queue to decide."
  if (secret) {
    const sql = database()
    const exp = Date.now() + 7 * 24 * 60 * 60 * 1000
    const urls: string[] = []
    for (const action of ["approve", "reject"] as const) {
      const nonce = randomUUID()
      await sql`INSERT INTO workbench_approval_tokens (nonce, user_id, action, expires_at) VALUES (${nonce}, ${user.id}, ${action}, ${new Date(exp)})`
      const token = signApprovalToken({ userId: user.id, action, nonce, exp }, secret)
      urls.push(`${action === "approve" ? "Approve" : "Reject"}: ${baseUrl()}/approve?token=${encodeURIComponent(token)}`)
    }
    links = urls.join("\n") + "\nLinks expire in 7 days and work once."
  } else {
    console.error(JSON.stringify({ event: "workbench-auth-config", reason: "auth-secret-missing-or-weak" }))
  }
  const msg = emailMessages.approvalRequest(sanitizeDisplayName(user.name), user.email, links)
  const result = await sendEmail("approval-request", owner, msg.subject, msg.text)
  if (!result.sent) {
    console.error(JSON.stringify({ event: "workbench-approval-email-failed", reason: result.reason ?? "unknown" }))
  }
}

/** Decide via signed single-use email link. */
export async function decideByToken(token: string) {
  const secret = authSecret()
  if (!secret) throw new Error("Approval links are not configured.")
  const payload = verifyApprovalToken(token, secret)
  if (!payload) throw new Error("This approval link is invalid or expired.")
  await ensureAuthSchema()
  const sql = database()
  const claimed = (await sql`UPDATE workbench_approval_tokens SET used_at = NOW() WHERE nonce = ${payload.nonce} AND user_id = ${payload.userId} AND action = ${payload.action} AND used_at IS NULL AND expires_at > NOW() RETURNING nonce`) as unknown[]
  if (claimed.length === 0) throw new Error("This approval link was already used or expired.")
  return applyDecision(payload.userId, payload.action)
}

async function applyDecision(userId: string, action: "approve" | "reject") {
  const sql = database()
  const status = action === "approve" ? "Active" : "Rejected"
  const rows = (await sql`UPDATE workbench_users SET status = ${status}, updated_at = NOW() WHERE id = ${userId} AND status = 'Pending' RETURNING email, name`) as Array<{ email: string; name: string }>
  if (rows.length === 0) throw new Error("This request was already decided.")
  // Invalidate any other outstanding approval links for this user.
  await sql`UPDATE workbench_approval_tokens SET used_at = NOW() WHERE user_id = ${userId} AND used_at IS NULL`
  const user = rows[0]
  const msg = action === "approve"
    ? emailMessages.acceptance(sanitizeDisplayName(user.name))
    : emailMessages.rejection(sanitizeDisplayName(user.name))
  const result = await sendEmail(action === "approve" ? "acceptance" : "rejection", user.email, msg.subject, msg.text)
  // Decision stands even if mail fails, but the caller/UI must not claim
  // the user was emailed when they were not (M5).
  return { status, emailSent: result.sent }
}

export async function listPendingUsers() {
  await ensureAuthSchema()
  const sql = database()
  return (await sql`SELECT id, name, email, created_at FROM workbench_users WHERE status = 'Pending' ORDER BY created_at ASC LIMIT 100`) as Array<{ id: string; name: string; email: string; created_at: string }>
}

export async function decidePendingUser(userId: string, action: "approve" | "reject") {
  await ensureAuthSchema()
  return applyDecision(userId, action)
}

export async function getSession(): Promise<AuthSession | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value
  if (!token) return null
  await ensureAuthSchema()
  const sql = database()
  const rows = (await sql`SELECT u.id, u.name, u.email, u.role, u.status, s.expires_at FROM workbench_sessions s JOIN workbench_users u ON u.id = s.user_id WHERE s.token_hash = ${hashToken(token)} AND s.expires_at > NOW() AND u.status = 'Active' AND u.must_change_password = FALSE LIMIT 1`) as Array<UserRow & { expires_at: string }>
  const row = rows[0]
  if (!row) {
    const cookieStore = await cookies()
    cookieStore.delete(SESSION_COOKIE)
    return null
  }
  return { user: toUser(row), expiresAt: new Date(row.expires_at).toISOString() }
}

export async function destroySession() {
  const cookieStore = await cookies()
  const token = cookieStore.get(SESSION_COOKIE)?.value
  if (token && process.env.DATABASE_URL) {
    await ensureAuthSchema()
    const sql = database()
    await sql`DELETE FROM workbench_sessions WHERE token_hash = ${hashToken(token)}`
  }
  cookieStore.delete(SESSION_COOKIE)
}

export async function requireSession() {
  const session = await getSession()
  if (!session) throw new AuthError("Authentication required", 401)
  return session
}

export async function requireRole(roles: readonly Role[]) {
  const session = await requireSession()
  if (!roles.includes(session.user.role)) throw new AuthError("You are not authorized for this action", 403)
  return session
}

export class AuthError extends Error {
  constructor(message: string, public status: 401 | 403) {
    super(message)
    this.name = "AuthError"
  }
}

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 12)
}

/**
 * Complete the forced first-login reset. Consumes the single-use reset
 * challenge atomically, replaces the temporary password hash (so the
 * temporary password can never be used again), clears the flag, and
 * invalidates sessions/OTPs. No session is issued: sign in normally
 * with the new permanent password + emailed code.
 */
export async function changePasswordWithResetToken(resetToken: string, newPassword: string) {
  const policyError = validateNewPassword(newPassword)
  if (policyError) throw new Error(policyError)
  await ensureAuthSchema()
  const sql = database()
  const rows = (await sql`SELECT r.id, r.user_id, r.expires_at, r.used_at, u.password_hash, u.must_change_password, u.status
    FROM workbench_password_resets r JOIN workbench_users u ON u.id = r.user_id
    WHERE r.token_hash = ${hashToken(resetToken)} LIMIT 1`) as Array<{
    id: string; user_id: string; expires_at: string; used_at: string | null
    password_hash: string; must_change_password: boolean; status: AccountStatus
  }>
  const row = rows[0]
  if (!row) throw new Error("This password-change step expired. Sign in again.")
  const rejection = passwordResetRejection({
    expiresAtMs: new Date(row.expires_at).getTime(),
    used: row.used_at !== null,
    mustChangePassword: row.must_change_password,
    status: row.status,
  })
  if (rejection) throw new Error(rejection)
  if (await bcrypt.compare(newPassword, row.password_hash))
    throw new Error("Choose a password different from the temporary password.")
  const claimed = (await sql`UPDATE workbench_password_resets SET used_at = NOW() WHERE id = ${row.id} AND used_at IS NULL AND expires_at > NOW() RETURNING id`) as unknown[]
  if (claimed.length === 0) throw new Error("This password-change step was already used. Sign in again.")
  const passwordHash = await hashPassword(newPassword)
  const updated = (await sql`UPDATE workbench_users SET password_hash = ${passwordHash}, must_change_password = FALSE, updated_at = NOW()
    WHERE id = ${row.user_id} AND must_change_password = TRUE AND status = 'Active' RETURNING id`) as unknown[]
  if (updated.length === 0) throw new Error("Password change is not required for this account. Sign in again.")
  await sql`DELETE FROM workbench_sessions WHERE user_id = ${row.user_id}`
  await sql`UPDATE workbench_login_otps SET consumed_at = NOW() WHERE user_id = ${row.user_id} AND consumed_at IS NULL`
  await sql`UPDATE workbench_password_resets SET used_at = NOW() WHERE user_id = ${row.user_id} AND used_at IS NULL`
  return { passwordChanged: true as const }
}

export async function createOwner(name: string, email: string, password: string) {
  await ensureAuthSchema()
  const sql = database()
  const passwordHash = await hashPassword(password)
  const id = `USR-${randomUUID()}`
  await sql`INSERT INTO workbench_users (id, name, email, password_hash, role) VALUES (${id}, ${name.trim()}, ${email.trim().toLowerCase()}, ${passwordHash}, 'OWNER')`
  return id
}