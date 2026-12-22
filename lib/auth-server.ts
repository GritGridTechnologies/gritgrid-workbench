import "server-only"

import { neon } from "@neondatabase/serverless"
import bcrypt from "bcryptjs"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { cookies } from "next/headers"
import type { Role } from "./types"
import type { AuthSession, AuthUser } from "./auth-types"
import {
  canLogin, generateOtp, hashOtp, otpMatches, otpRejection, signApprovalToken,
  verifyApprovalToken, OTP_TTL_MS, OTP_RESEND_COOLDOWN_MS, type AccountStatus,
} from "./auth-flow"
import { baseUrl, emailConfigured, ownerEmail, sendEmail } from "./email"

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
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_login_at TIMESTAMPTZ
      )`
      await sql`CREATE UNIQUE INDEX IF NOT EXISTS workbench_users_email_lower_idx ON workbench_users (LOWER(email))`
      await sql`CREATE TABLE IF NOT EXISTS workbench_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES workbench_users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`
      await sql`CREATE INDEX IF NOT EXISTS workbench_sessions_user_idx ON workbench_sessions (user_id)`
      await sql`CREATE INDEX IF NOT EXISTS workbench_sessions_expiry_idx ON workbench_sessions (expires_at)`
      // Widen status check on pre-existing tables (Pending/Rejected for sign-up approval).
      await sql`ALTER TABLE workbench_users DROP CONSTRAINT IF EXISTS workbench_users_status_check`
      await sql`ALTER TABLE workbench_users ADD CONSTRAINT workbench_users_status_check CHECK (status IN ('Active', 'Disabled', 'Pending', 'Rejected'))`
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
        expires_at TIMESTAMPTZ NOT NULL,
        last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        consumed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
  const rows = (await sql`SELECT id, name, email, password_hash, role, status FROM workbench_users WHERE LOWER(email) = LOWER(${email.trim()}) LIMIT 1`) as Array<UserRow & { password_hash: string }>
  return rows[0] ?? null
}

/**
 * Step 1 of login: verify password for an Active account, then email a
 * 6-digit OTP. No session is issued here. Pending/Rejected/Disabled and
 * unknown accounts get the same generic error.
 */
export async function beginLogin(email: string, password: string) {
  const row = await findUserByEmail(email)
  if (!row || !canLogin(row.status) || !(await bcrypt.compare(password, row.password_hash))) {
    throw new Error("Invalid email or password")
  }
  if (!emailConfigured()) {
    console.error("[workbench-auth] OTP email not configured; login blocked (fail closed).")
    throw new Error("Email verification is not configured. Contact the owner.")
  }
  const sql = database()
  const challengeId = randomUUID()
  const challenge = randomBytes(32).toString("base64url")
  const code = generateOtp()
  const expiresAt = new Date(Date.now() + OTP_TTL_MS)
  await sql`INSERT INTO workbench_login_otps (id, user_id, challenge_hash, code_hash, expires_at) VALUES (${challengeId}, ${row.id}, ${hashToken(challenge)}, ${hashOtp(challengeId, code)}, ${expiresAt})`
  const result = await sendEmail(
    row.email,
    "Your GritGrid Workbench sign-in code",
    `Your one-time sign-in code is ${code}. It expires in 10 minutes. If you did not try to sign in, ignore this email and tell the owner.`,
  )
  if (!result.sent) throw new Error("Could not send the verification email. Try again shortly.")
  return { otpRequired: true as const, challenge }
}

export async function resendOtp(challenge: string) {
  await ensureAuthSchema()
  const sql = database()
  const rows = (await sql`SELECT o.id, o.user_id, o.expires_at, o.last_sent_at, o.consumed_at, u.email, u.status FROM workbench_login_otps o JOIN workbench_users u ON u.id = o.user_id WHERE o.challenge_hash = ${hashToken(challenge)} LIMIT 1`) as Array<{ id: string; user_id: string; expires_at: string; last_sent_at: string; consumed_at: string | null; email: string; status: AccountStatus }>
  const row = rows[0]
  if (!row || row.consumed_at || !canLogin(row.status)) throw new Error("Sign in again to get a new code.")
  if (Date.now() - new Date(row.last_sent_at).getTime() < OTP_RESEND_COOLDOWN_MS)
    throw new Error("Please wait a minute before requesting another code.")
  const code = generateOtp()
  const expiresAt = new Date(Date.now() + OTP_TTL_MS)
  await sql`UPDATE workbench_login_otps SET code_hash = ${hashOtp(row.id, code)}, attempts = 0, expires_at = ${expiresAt}, last_sent_at = NOW() WHERE id = ${row.id}`
  const result = await sendEmail(row.email, "Your GritGrid Workbench sign-in code",
    `Your one-time sign-in code is ${code}. It expires in 10 minutes.`)
  if (!result.sent) throw new Error("Could not send the verification email. Try again shortly.")
  return { otpRequired: true as const }
}

/** Step 2 of login: verify OTP, then issue the session + login notification. */
export async function verifyOtpAndLogin(challenge: string, code: string) {
  await ensureAuthSchema()
  const sql = database()
  const rows = (await sql`SELECT o.id, o.code_hash, o.attempts, o.expires_at, o.consumed_at, u.id AS user_id, u.name, u.email, u.role, u.status FROM workbench_login_otps o JOIN workbench_users u ON u.id = o.user_id WHERE o.challenge_hash = ${hashToken(challenge)} LIMIT 1`) as Array<{ id: string; code_hash: string; attempts: number; expires_at: string; consumed_at: string | null; user_id: string; name: string; email: string; role: Role; status: AccountStatus }>
  const row = rows[0]
  if (!row || !canLogin(row.status)) throw new Error("Invalid or expired code. Sign in again.")
  const rejection = otpRejection({ expiresAtMs: new Date(row.expires_at).getTime(), attempts: row.attempts, consumed: Boolean(row.consumed_at) })
  if (rejection) throw new Error(rejection)
  if (!otpMatches(row.id, code.trim(), row.code_hash)) {
    await sql`UPDATE workbench_login_otps SET attempts = attempts + 1 WHERE id = ${row.id}`
    throw new Error("Invalid code. Check the email and try again.")
  }
  await sql`UPDATE workbench_login_otps SET consumed_at = NOW() WHERE id = ${row.id} AND consumed_at IS NULL`
  const session = await issueSession({ id: row.user_id, name: row.name, email: row.email, role: row.role, status: row.status })
  void sendEmail(row.email, "GritGrid Workbench sign-in",
    `You signed in to the GritGrid Workbench at ${new Date().toISOString()}. If this was not you, tell the owner immediately.`)
  return session
}

/** Public sign-up: creates a Pending EMPLOYEE; caller returns a generic message. */
export async function signUp(name: string, email: string, password: string): Promise<void> {
  await ensureAuthSchema()
  const sql = database()
  const existing = await findUserByEmail(email)
  if (existing) return // generic response upstream; never reveal existence
  const id = `USR-${randomUUID()}`
  const passwordHash = await hashPassword(password)
  try {
    await sql`INSERT INTO workbench_users (id, name, email, password_hash, role, status) VALUES (${id}, ${name.trim()}, ${email.trim().toLowerCase()}, ${passwordHash}, 'EMPLOYEE', 'Pending')`
  } catch {
    return // unique-index race: stay generic
  }
  await notifyOwnerOfSignup({ id, name: name.trim(), email: email.trim().toLowerCase() })
}

async function notifyOwnerOfSignup(user: { id: string; name: string; email: string }) {
  const owner = ownerEmail()
  const secret = process.env.WORKBENCH_AUTH_SECRET?.trim()
  if (!owner) {
    console.error("[workbench-auth] WORKBENCH_OWNER_EMAIL not set; approval email not sent. Use the in-app pending queue.")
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
    console.error("[workbench-auth] WORKBENCH_AUTH_SECRET not set; approval links unavailable, queue only.")
  }
  await sendEmail(owner, "Workbench sign-up approval request",
    `${user.name} (${user.email}) requested a GritGrid Workbench account.\n\n${links}`)
}

/** Decide via signed single-use email link. */
export async function decideByToken(token: string) {
  const secret = process.env.WORKBENCH_AUTH_SECRET?.trim()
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
  await sendEmail(user.email,
    action === "approve" ? "Your GritGrid Workbench account is approved" : "Your GritGrid Workbench request",
    action === "approve"
      ? `Hi ${user.name}, the owner approved your account. Sign in at ${baseUrl()}/login with the email and password you registered; a one-time code will be emailed at each sign-in.`
      : `Hi ${user.name}, your Workbench account request was not approved. Contact the owner if you believe this is a mistake.`)
  return { status }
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
  const rows = (await sql`SELECT u.id, u.name, u.email, u.role, u.status, s.expires_at FROM workbench_sessions s JOIN workbench_users u ON u.id = s.user_id WHERE s.token_hash = ${hashToken(token)} AND s.expires_at > NOW() AND u.status = 'Active' LIMIT 1`) as Array<UserRow & { expires_at: string }>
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

export async function createOwner(name: string, email: string, password: string) {
  await ensureAuthSchema()
  const sql = database()
  const passwordHash = await hashPassword(password)
  const id = `USR-${randomUUID()}`
  await sql`INSERT INTO workbench_users (id, name, email, password_hash, role) VALUES (${id}, ${name.trim()}, ${email.trim().toLowerCase()}, ${passwordHash}, 'OWNER')`
  return id
}