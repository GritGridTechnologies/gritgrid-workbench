import "server-only"

import { neon } from "@neondatabase/serverless"
import bcrypt from "bcryptjs"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { cookies } from "next/headers"
import type { Role } from "./types"
import type { AuthSession, AuthUser } from "./auth-types"
import {
  canLogin, generateOtp, hashOtp, otpMatches, sanitizeDisplayName,
  OTP_MAX_ATTEMPTS, OTP_MAX_RESENDS, OTP_TTL_MS,
  OTP_RESEND_COOLDOWN_MS, PASSWORD_RESET_TTL_MS, passwordResetRejection,
  validateNewPassword, forgotPasswordEligible, type AccountStatus,
  type PasswordResetPurpose, OWNER_PROMOTION_SQL, ownerPromotionOutcome,
  OWNER_CHANGE_INITIATE_SQL, OWNER_CHANGE_COUNTERSIGN_SQL,
  OWNER_CHANGE_REJECT_SQL, OWNER_DEMOTION_SQL, OWNER_AUDIT_QUERY_SQL,
  OWNER_GOVERNANCE_LOCK_SQL,
  type OwnerChangeInitiateRow,
  type OwnerPromotionRow, SESSION_ISSUE_SQL, PASSWORD_RESET_COMPLETION_SQL,
  LOGIN_OTP_MINT_SQL, SIGNUP_OTP_MINT_SQL, FORGOT_RESET_MINT_SQL,
  FORCED_RESET_MINT_SQL, DECISION_APPLY_SQL,
  NOTIFICATION_OUTBOX_INSERT_SQL, NOTIFICATION_OUTBOX_MARK_SQL,
  NOTIFICATION_OUTBOX_CLAIM_SQL, NOTIFICATION_OUTBOX_FINALIZE_SQL,
  OWNER_OBLIGATION_RECIPIENT, NOTIFICATION_OWNER_OBLIGATION_INSERT_SQL,
  NOTIFICATION_OWNER_OBLIGATION_FALLBACK_INSERT_SQL,
  NOTIFICATION_OWNER_OBLIGATION_REQUEUE_SQL, NOTIFICATION_OWNER_COVERED_SQL,
  NOTIFICATION_OWNER_INFLIGHT_SQL, NOTIFICATION_OWNER_OBLIGATION_ASSIGN_EVENT_SQL,
  NOTIFICATION_OWNER_OBLIGATION_RELEASE_SQL, isCanonicalEventId,
  recoverOwnerObligationFlow, RATE_LIMIT_RESERVE_ATTEMPT_SQL,
  RATE_LIMIT_ATTEMPT_EVIDENCE_SQL, RATE_LIMIT_CLEANUP_SQL,
  parseRateLimitReserveAttemptRow, parseAttemptEvidenceRow,
  stepUpFaultBudgetKey,
  STEP_UP_WINDOW_SECONDS,
  STEP_UP_AUDIT_SQL, RATE_LIMIT_RESERVE_SQL, RATE_LIMIT_RELEASE_SQL,
  STEP_UP_PASSWORD_HASH_SQL, verifyStepUpFlow, stepUpPasswordAcceptable,
  RATE_LIMIT_STATE_SQL, parseRateLimitReserveRow, parseRateLimitStateRow,
  verifyRateLimitRelease, notifyOwnersAndTargetFlow, notifyDeliveryIncomplete,
  validId, dedupeRecipients, classifyRecipients, safeIsoTimestamp,
  notifyOwnerOfSignupFlow, ownerAuditNextCursor, sendResetMailOrKillFlow,
  isNotificationOutboxKind, normalizeRetryLimit,
  outboxRowIdForEventRecipient, providerIdempotencyKeyForOutboxRow,
  RESET_KILL_FALLBACK_SQL, NOTIFICATION_OUTBOX_EXISTING_SQL,
  NOTIFICATION_OUTBOX_RESURRECT_DEAD_SQL, resolveExistingOutboxRowFlow,
} from "./auth-flow"
import { baseUrl, emailConfigured, emailMessages, sendEmail, tryBaseUrl, type EmailKind } from "./email"
import {
  EXPECTED_AUTH_SCHEMA_VERSION, REQUIRED_AUTH_COLUMNS, REQUIRED_AUTH_TABLES,
  evaluateAuthSchema, migrationLedgerError, missingAuthObjects,
} from "./auth-schema"

export const SESSION_COOKIE = "gg_session"
export const SESSION_TTL_SECONDS = 60 * 60 * 8

type UserRow = {
  id: string
  name: string
  email: string
  role: Role
  status: AccountStatus
}

let schemaVerifyPromise: Promise<void> | null = null

function database() {
  const url = process.env.DATABASE_URL?.trim()
  if (!url) throw new Error("DATABASE_URL is not configured")
  return neon(url)
}

/**
 * Verify (never mutate) the auth schema. The schema is created only by
 * the explicit, versioned migrations under db/migrations/ (0001, 0002, ...)
 * applied via `npm run db:migrate`; startup and requests run no DDL.
 * If the recorded version is missing/older than expected, or required
 * tables/columns are absent, this fails closed with a clear error so
 * the operator runs the migration instead of the app silently
 * improvising schema during a request. Verification is cached per
 * process after success; failures are not cached, so applying the
 * migration recovers without a restart.
 */
export function verifyAuthSchema() {
  if (!schemaVerifyPromise) {
    const sql = database()
    schemaVerifyPromise = (async () => {
      const tableRows = (await sql`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name = ANY(${[...REQUIRED_AUTH_TABLES]})`) as Array<{ table_name: string }>
      const tables = new Set(tableRows.map((r) => r.table_name))
      const columnRows = (await sql`
        SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = ANY(${Object.keys(REQUIRED_AUTH_COLUMNS)})`) as Array<{
        table_name: string
        column_name: string
      }>
      const columns = new Set(columnRows.map((r) => `${r.table_name}.${r.column_name}`))
      let appliedVersion: number | null = null
      let ledgerError: string | null = null
      if (tables.has("workbench_schema_migrations")) {
        const rows = (await sql`
          SELECT version, name FROM public.workbench_schema_migrations
          ORDER BY version ASC`) as Array<{ version: number; name: string }>
        if (rows.length > 0)
          appliedVersion = Number(rows[rows.length - 1].version)
        ledgerError = migrationLedgerError(rows)
      }
      const verdict = evaluateAuthSchema({
        appliedVersion,
        missingObjects: missingAuthObjects(tables, columns),
        ledgerError,
      })
      if (!verdict.ok) {
        console.error(
          JSON.stringify({
            event: "workbench-auth-schema-not-migrated",
            expectedVersion: EXPECTED_AUTH_SCHEMA_VERSION,
            appliedVersion,
          }),
        )
        throw new Error(verdict.error)
      }
    })().catch((error) => {
      schemaVerifyPromise = null
      throw error
    })
  }
  return schemaVerifyPromise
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
  return (await dbRateLimitCount(key, windowSeconds)) > limit
}

async function dbRateLimitCount(key: string, windowSeconds: number): Promise<number> {
  await verifyAuthSchema()
  const sql = database()
  const rows = (await sql.query(RATE_LIMIT_RESERVE_SQL,
    [hashToken(`ratelimit:${key}`), windowSeconds])) as Array<{ count: number; window_start: string }>
  // Empty/malformed RETURNING is a hard error (R546-3), never
  // count 0 failing open.
  return parseRateLimitReserveRow(rows[0]).count
}

/** Reserve one attempt slot atomically (same fixed window as
 * dbRateLimitCount) and return the count + window identity, so a
 * successful step-up can release exactly its own reservation:
 * successes never count toward the failure cap, while parallel
 * guesses still cannot exceed it. */
async function dbRateLimitReserve(key: string, windowSeconds: number) {
  await verifyAuthSchema()
  const sql = database()
  const rows = (await sql.query(RATE_LIMIT_RESERVE_SQL,
    [hashToken(`ratelimit:${key}`), windowSeconds])) as Array<{ count: number; window_start: string }>
  return parseRateLimitReserveRow(rows[0])
}

/** Current unexpired reservation state for ambiguous-reserve
 * reconciliation (R546-3); null when no live window exists. */
async function dbRateLimitState(key: string, windowSeconds: number) {
  const sql = database()
  const rows = (await sql.query(RATE_LIMIT_STATE_SQL,
    [hashToken(`ratelimit:${key}`), windowSeconds])) as Array<{ count: number; window_start: string }>
  if (rows.length === 0) return null
  return parseRateLimitStateRow(rows[0])
}

/** Reserve with durable attempt evidence (R551F-2): one atomic
 * statement writes the reservation and its marker. */
async function dbRateLimitReserveAttempt(
  key: string, windowSeconds: number, actorId: string, attemptId: string,
) {
  await verifyAuthSchema()
  const sql = database()
  const rows = (await sql.query(RATE_LIMIT_RESERVE_ATTEMPT_SQL,
    [hashToken(`ratelimit:${key}`), windowSeconds,
     hashToken(`ratelimit-attempt:${actorId}:${attemptId}`)])) as Array<{ count: number; window_start: string; marker_written: boolean }>
  // Exact count + marker-collision outcome (R571P-5).
  return parseRateLimitReserveAttemptRow(rows[0])
}

async function dbRateLimitAttemptEvidence(actorId: string, attemptId: string) {
  const sql = database()
  const rows = (await sql.query(RATE_LIMIT_ATTEMPT_EVIDENCE_SQL,
    [hashToken(`ratelimit-attempt:${actorId}:${attemptId}`),
     hashToken(`ratelimit:stepup:${actorId}`),
     STEP_UP_WINDOW_SECONDS])) as Array<{ count: number; window_start: string; current_count: number | null; current_window_start: string | null }>
  if (rows.length === 0) return null
  return parseAttemptEvidenceRow(rows[0])
}

/** Bounded expired rate-limit cleanup (R551F-3), best-effort: a
 * cleanup failure is signalled, never fails the caller's action. */
async function cleanupExpiredRateLimits() {
  try {
    const sql = database()
    await sql.query(RATE_LIMIT_CLEANUP_SQL, [])
  } catch {
    console.error(JSON.stringify(
      { event: "workbench-rate-limit-cleanup-failed" }))
  }
}

async function dbRateLimitRelease(
  key: string, windowStart: string | null,
): Promise<boolean> {
  if (!windowStart) return false
  const sql = database()
  const rows = (await sql.query(RATE_LIMIT_RELEASE_SQL,
    [hashToken(`ratelimit:${key}`), windowStart])) as Array<{ count: number; window_start: string }>
  if (rows.length === 1) return verifyRateLimitRelease(rows, windowStart, null)
  // Zero-row: only already-gone state counts as released (R551C-1).
  const state = await dbRateLimitState(key, STEP_UP_WINDOW_SECONDS)
  return verifyRateLimitRelease(rows, windowStart, state)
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
  const inserted = (await sql.query(SESSION_ISSUE_SQL, [sessionId, row.id, hashToken(token), expiresAt, row.role])) as unknown[]
  if (inserted.length === 0) throw new Error("Invalid or expired code. Sign in again.")
  await sql`UPDATE workbench_users SET last_login_at = NOW(), updated_at = NOW() WHERE id = ${row.id} AND role = ${row.role}`
  const cookieStore = await cookies()
  cookieStore.set(SESSION_COOKIE, token, cookieOptions())
  return { user: toUser(row), expiresAt: expiresAt.toISOString() } satisfies AuthSession
}

async function findUserByEmail(email: string) {
  await verifyAuthSchema()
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
  const challengeId = randomUUID()
  const challenge = randomBytes(32).toString("base64url")
  const code = generateOtp()
  const expiresAt = new Date(Date.now() + OTP_TTL_MS)
  // Q1c/Q1e: mint + invalidate-earlier-challenges (M1) as one guarded
  // statement keyed on the snapshot role. If a promotion committed
  // after the password check, this mints and invalidates nothing.
  const minted = (await sql.query(LOGIN_OTP_MINT_SQL,
    [challengeId, row.id, hashToken(challenge), hashOtp(challengeId, code, secret), expiresAt, row.role, row.password_hash])) as unknown[]
  if (minted.length === 0) throw new Error("Invalid email or password")
  const msg = emailMessages.otp(code)
  const result = await sendEmail("otp", row.email, msg.subject, msg.text)
  if (!result.sent) {
    await sql`UPDATE workbench_login_otps SET consumed_at = NOW() WHERE id = ${challengeId}`
    throw new Error("Could not send the verification email. Try again shortly.")
  }
  return { otpRequired: true as const, challenge }
}

export async function resendOtp(challenge: string) {
  await verifyAuthSchema()
  const secret = authSecret()
  if (!secret) throw new Error("Sign in again to get a new code.")
  const sql = database()
  // Atomically claim the resend slot: only a live (unconsumed, unexpired)
  // challenge under the resend cap and past cooldown can claim, exactly
  // once per cooldown even under concurrency. Attempts are NOT reset and
  // expiry is NOT extended, so resends cannot mint fresh guess batches.
  const claimed = (await sql`UPDATE workbench_login_otps o SET last_sent_at = NOW(), resends = resends + 1
    FROM workbench_users u
    WHERE o.user_id = u.id AND o.challenge_hash = ${hashToken(challenge)} AND o.purpose = 'LOGIN'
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
  await verifyAuthSchema()
  const secret = authSecret()
  if (!secret) throw new Error("Invalid or expired code. Sign in again.")
  const sql = database()
  // Atomically count this attempt against a live challenge; concurrent
  // guesses cannot exceed the cap because the increment+guard is one UPDATE.
  const rows = (await sql`UPDATE workbench_login_otps o SET attempts = attempts + 1
    FROM workbench_users u
    WHERE o.user_id = u.id AND o.challenge_hash = ${hashToken(challenge)} AND o.purpose = 'LOGIN'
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
    // Invalidate only prior FORCED_FIRST_LOGIN challenges; a pending
    // FORGOT_PASSWORD token is a different purpose (and cannot be
    // consumed while must_change_password is set — see
    // passwordResetRejection).
    const resetToken = randomBytes(32).toString("base64url")
    // Q1c/Q1e: guarded mint (snapshot role + must-change) folding in
    // prior FORCED_FIRST_LOGIN invalidation; stale snapshot mints and
    // invalidates nothing.
    const minted = (await sql.query(FORCED_RESET_MINT_SQL,
      [randomUUID(), row.user_id, hashToken(resetToken), new Date(Date.now() + PASSWORD_RESET_TTL_MS), row.role])) as unknown[]
    if (minted.length === 0) throw new Error("Invalid or expired code. Sign in again.")
    return { passwordChangeRequired: true as const, resetChallenge: resetToken }
  }
  const session = await issueSession({ id: row.user_id, name: row.name, email: row.email, role: row.role, status: row.status })
  const msg = emailMessages.loginNotification(new Date().toISOString())
  void sendEmail("login-notification", row.email, msg.subject, msg.text)
  return session
}

/**
 * Public sign-up (owner-confirmed policy): user-chosen password hashed
 * at creation, account starts Unverified, single-use expiring email
 * OTP (purpose SIGNUP_VERIFY) must be verified before the account
 * becomes Pending (PENDING_APPROVAL) and the owner is notified. No
 * session or protected access at any pre-approval stage. Returns a
 * challenge token; for non-eligible duplicates a dummy challenge that
 * can never verify, so responses stay generic (anti-enumeration). A
 * duplicate Unverified signup re-issues a fresh OTP to that mailbox.
 */
export async function signUp(name: string, email: string, password: string): Promise<{ challenge: string }> {
  await verifyAuthSchema()
  const sql = database()
  const passwordHash = await hashPassword(password)
  const id = `USR-${randomUUID()}`
  const cleanName = sanitizeDisplayName(name)
  const cleanEmail = email.trim().toLowerCase()
  const inserted = (await sql`INSERT INTO workbench_users (id, name, email, password_hash, role, status)
    VALUES (${id}, ${cleanName}, ${cleanEmail}, ${passwordHash}, 'EMPLOYEE', 'Unverified')
    ON CONFLICT (LOWER(email)) DO NOTHING RETURNING id`) as Array<{ id: string }>
  let userId = inserted[0]?.id
  if (!userId) {
    const existing = await findUserByEmail(cleanEmail)
    if (!existing || existing.status !== "Unverified") {
      return { challenge: randomBytes(32).toString("base64url") } // dummy, never stored
    }
    userId = existing.id
  }
  const challenge = await issueSignupOtp(userId, cleanEmail)
  return { challenge }
}

async function issueSignupOtp(userId: string, email: string): Promise<string> {
  const secret = authSecret()
  if (!secret || !emailConfigured()) {
    console.error(JSON.stringify({ event: "workbench-auth-config", reason: !secret ? "auth-secret-missing-or-weak" : "email-not-configured" }))
    return randomBytes(32).toString("base64url") // fail closed, generic upstream
  }
  const sql = database()
  const challengeId = randomUUID()
  const challenge = randomBytes(32).toString("base64url")
  const code = generateOtp()
  // Q1c/Q1e: guarded mint (still Unverified) folding in prior
  // SIGNUP_VERIFY invalidation; a state flip first mints/invalidates
  // nothing and the caller gets a dummy challenge (generic upstream).
  const minted = (await sql.query(SIGNUP_OTP_MINT_SQL,
    [challengeId, userId, hashToken(challenge), hashOtp(challengeId, code, secret), new Date(Date.now() + OTP_TTL_MS)])) as unknown[]
  if (minted.length === 0) return randomBytes(32).toString("base64url")
  const msg = emailMessages.signupOtp(code)
  const result = await sendEmail("signup-otp", email, msg.subject, msg.text)
  if (!result.sent) {
    await sql`UPDATE workbench_login_otps SET consumed_at = NOW() WHERE id = ${challengeId}`
  }
  return challenge
}

/**
 * Verify signup email OTP: purpose + Unverified state re-checked
 * atomically, attempts capped, single-use claim. Success transitions
 * Unverified -> Pending (PENDING_APPROVAL), stamps email_verified_at,
 * and only then notifies the owner. Issues NO session.
 */
export async function verifySignupOtp(challenge: string, code: string) {
  await verifyAuthSchema()
  const secret = authSecret()
  if (!secret) throw new Error("Invalid or expired code. Sign up again.")
  const sql = database()
  const rows = (await sql`UPDATE workbench_login_otps o SET attempts = attempts + 1
    FROM workbench_users u
    WHERE o.user_id = u.id AND o.challenge_hash = ${hashToken(challenge)} AND o.purpose = 'SIGNUP_VERIFY'
      AND o.consumed_at IS NULL AND o.expires_at > NOW() AND o.attempts < ${OTP_MAX_ATTEMPTS}
      AND u.status = 'Unverified'
    RETURNING o.id, o.code_hash, u.id AS user_id, u.name, u.email`) as Array<{ id: string; code_hash: string; user_id: string; name: string; email: string }>
  const row = rows[0]
  if (!row) throw new Error("Invalid or expired code. Sign up again.")
  if (!otpMatches(row.id, code.trim(), row.code_hash, secret)) {
    throw new Error("Invalid code. Check the email and try again.")
  }
  const consumed = (await sql`UPDATE workbench_login_otps SET consumed_at = NOW() WHERE id = ${row.id} AND purpose = 'SIGNUP_VERIFY' AND consumed_at IS NULL RETURNING id`) as unknown[]
  if (consumed.length === 0) throw new Error("This code was already used. Sign up again.")
  const updated = (await sql`UPDATE workbench_users SET status = 'Pending', email_verified_at = NOW(), updated_at = NOW()
    WHERE id = ${row.user_id} AND status = 'Unverified' RETURNING id`) as unknown[]
  if (updated.length === 0) throw new Error("This account is not awaiting email verification.")
  await notifyOwnerOfSignup({ id: row.user_id, name: row.name, email: row.email })
  return { emailVerified: true as const, status: "Pending" as const }
}

export async function resendSignupOtp(challenge: string) {
  await verifyAuthSchema()
  const secret = authSecret()
  if (!secret) throw new Error("Sign up again to get a new code.")
  const sql = database()
  const claimed = (await sql`UPDATE workbench_login_otps o SET last_sent_at = NOW(), resends = resends + 1
    FROM workbench_users u
    WHERE o.user_id = u.id AND o.challenge_hash = ${hashToken(challenge)} AND o.purpose = 'SIGNUP_VERIFY'
      AND o.consumed_at IS NULL AND o.expires_at > NOW() AND u.status = 'Unverified'
      AND o.resends < ${OTP_MAX_RESENDS}
      AND o.last_sent_at <= NOW() - make_interval(secs => ${OTP_RESEND_COOLDOWN_MS / 1000})
    RETURNING o.id, u.email`) as Array<{ id: string; email: string }>
  const row = claimed[0]
  if (!row) throw new Error("Please wait a minute before requesting another code, or sign up again.")
  const code = generateOtp()
  const msg = emailMessages.signupOtp(code)
  const result = await sendEmail("signup-otp", row.email, msg.subject, msg.text)
  if (!result.sent) throw new Error("Could not send the verification email. Your previous code still works.")
  await sql`UPDATE workbench_login_otps SET code_hash = ${hashOtp(row.id, code, secret)} WHERE id = ${row.id} AND purpose = 'SIGNUP_VERIFY' AND consumed_at IS NULL`
  return { otpRequired: true as const }
}

/**
 * Durable outbox send for NON-SECRET mail only (owner-change,
 * approval-request, acceptance, rejection): the outbox row is
 * written before the attempt and marked sent/failed after, so a
 * provider failure or crash leaves a retryable record. OTP/reset
 * secret mail never goes through here. Mail failure is reported,
 * never faked, and never rolls back a committed transition.
 */
async function sendViaOutbox(
  kind: Extract<EmailKind, "approval-request" | "acceptance" | "rejection" | "owner-change">,
  to: string, subject: string, text: string, eventId: string | null = null,
  signal?: AbortSignal,
) {
  const sql = database()
  // WB103: event-bound sends use the deterministic event+recipient
  // row id, so a late landing / recovery re-send cannot duplicate.
  const id = eventId ? outboxRowIdForEventRecipient(eventId, to) : randomUUID()
  if (signal?.aborted) return { sent: false, reason: "provider-aborted" }
  const inserted = (await sql.query(NOTIFICATION_OUTBOX_INSERT_SQL,
    [id, kind, to, subject, text, eventId])) as unknown[]
  if (inserted.length === 0) {
    // WB107: row already exists (initial/late/recovery send) --
    // its status governs, never a blanket sent:false and never a
    // duplicate copy: sent completes, pending/failed stays with
    // the retry worker, dead is resurrected once (fenced) and
    // resent below under the same provider idempotency key, and
    // unknown/mismatched identity is reported unsent.
    const existing = await resolveExistingOutboxRowFlow({
      expected: { kind, recipient: to, eventId },
      readExisting: async () =>
        (await sql.query(NOTIFICATION_OUTBOX_EXISTING_SQL, [id])) as unknown[],
      resurrectDead: async () =>
        ((await sql.query(NOTIFICATION_OUTBOX_RESURRECT_DEAD_SQL,
          [id])) as unknown[]).length === 1,
    })
    if (existing.action === "sent")
      return { sent: true, reason: existing.reason }
    if (existing.action !== "resend") {
      if (existing.action === "unknown")
        console.error(JSON.stringify({ event: "workbench-notify-failed",
          kind, reason: existing.reason }))
      return { sent: false, reason: existing.reason }
    }
    // Resurrected dead row: fall through to the single resend.
  }
  const result = await sendEmail(kind, to, subject, text,
    { idempotencyKey: providerIdempotencyKeyForOutboxRow(id), signal })
  const marked = (await sql.query(NOTIFICATION_OUTBOX_MARK_SQL,
    [id, result.sent ? "sent" : "failed", result.reason ?? null])) as unknown[]
  if (marked.length === 0) {
    // A retry worker finalized first; its fenced outcome stands.
    console.error(JSON.stringify({ event: "workbench-notify-failed", kind, reason: "outbox-mark-fenced" }))
  }
  return result
}

/**
 * Notify EVERY Active OWNER row of a pending signup (equal-owner
 * parity: recipients come from the DB, never a singular env
 * mailbox) with a queue link only -- bearer approval tokens are
 * retired, so the mail carries no decision authority. Either owner
 * decides in the authenticated queue with step-up password.
 */
/** R571U-2: durable obligation for a signup notice whose owner
 * set could not be derived/sent completely. The obligation row
 * (owner-change kind, marker recipient) is recovered by the
 * retry worker, which re-derives current owners and sends the
 * same subject/body to anyone uncovered. Best-effort: failure
 * is logged, never misreports the committed signup. */
async function persistSignupNotifyObligation(
  subject: string, text: string, obligationId: string,
): Promise<boolean> {
  try {
    const sql = database()
    const rows = (await sql.query(NOTIFICATION_OWNER_OBLIGATION_INSERT_SQL,
      [obligationId, subject, text, obligationId])) as unknown[]
    return rows.length === 1
  } catch {
    console.error(JSON.stringify({ event: "workbench-notify-failed", kind: "approval-request", reason: "obligation-persist-failed" }))
    return false
  }
}

async function notifyOwnerOfSignup(user: { id: string; name: string; email: string }) {
  // R571U-1 + GPT99 P2: signup already committed (Pending); the
  // seam flow never throws -- a throwing or non-array owner
  // query persists the durable obligation and returns, so the
  // committed signup is never misreported as failed.
  const origin = tryBaseUrl()
  const links = origin
    ? `Sign in and decide in the pending-approvals queue: ${origin}/pending\n` +
      "Either owner may approve or reject with their step-up password."
    : "Open the Workbench pending-approvals queue to decide. " +
      "Either owner may approve or reject with their step-up password."
  const msg = emailMessages.approvalRequest(sanitizeDisplayName(user.name), user.email, links)
  await notifyOwnerOfSignupFlow({
    queryOwners: async () => {
      const sql = database()
      return sql`SELECT email FROM workbench_users
        WHERE role = 'OWNER' AND status = 'Active' ORDER BY created_at ASC`
    },
    persistObligation: (obligationId) =>
      persistSignupNotifyObligation(msg.subject, msg.text, obligationId),
    persistFallbackObligation: async (obligationId) => {
      try {
        const sql = database()
        const rows = (await sql.query(
          NOTIFICATION_OWNER_OBLIGATION_FALLBACK_INSERT_SQL,
          [obligationId, msg.subject, msg.text])) as unknown[]
        return rows.length === 1
      } catch { return false }
    },
    sendToOwner: (email) =>
      sendViaOutbox("approval-request", email, msg.subject, msg.text),
    onFailure: (reason) => {
      console.error(JSON.stringify({
        event: reason === "owner-cardinality-breach" || reason === "no-active-owner"
          ? "workbench-auth-config" : "workbench-notify-failed",
        kind: "approval-request", reason }))
    },
  })
}

/**
 * Bearer approval links are RETIRED (#77): a presented legacy token
 * decides nothing and consumes nothing. Decisions happen only in
 * the authenticated owner queue with step-up password, identically
 * for both owners.
 */
export async function decideByToken(_token: string): Promise<never> {
  throw new Error(
    "Approval links are retired. Sign in as an owner and decide in the pending-approvals queue.")
}

async function applyDecision(
  actor: AuthUser, userId: string, action: "approve" | "reject",
) {
  const sql = database()
  const status = action === "approve" ? "Active" : "Rejected"
  // Decision + legacy approval-token invalidation + actor-named
  // append-only audit in one statement gated on the Pending
  // transition and the actor being an Active OWNER; a denied
  // decision by an owner is audited in the same statement.
  const rows = (await sql.query(DECISION_APPLY_SQL,
    [userId, status, actor.id, randomUUID()])) as Array<{ email: string; name: string }>
  if (rows.length === 0) throw new Error("This request was already decided.")
  const user = rows[0]
  const msg = action === "approve"
    ? emailMessages.acceptance(sanitizeDisplayName(user.name))
    : emailMessages.rejection(sanitizeDisplayName(user.name))
  let emailSent = false
  try {
    const result = await sendViaOutbox(
      action === "approve" ? "acceptance" : "rejection", user.email, msg.subject, msg.text)
    emailSent = result.sent
  } catch {
    console.error(JSON.stringify({ event: "workbench-notify-failed", kind: action }))
  }
  // Decision stands even if mail/outbox fails, but the caller/UI must
  // not claim the user was emailed when they were not (M5, #78 P2-5).
  return { status, emailSent }
}

export async function listPendingUsers() {
  await verifyAuthSchema()
  const sql = database()
  return (await sql`SELECT id, name, email, created_at FROM workbench_users WHERE status = 'Pending' ORDER BY created_at ASC LIMIT 100`) as Array<{ id: string; name: string; email: string; created_at: string }>
}

export async function decidePendingUser(
  actor: AuthUser, userId: string, action: "approve" | "reject",
  stepUpPassword?: unknown,
) {
  if (!validId(userId)) throw new Error("This request was already decided.")
  await verifyAuthSchema()
  await verifyStepUp(actor, stepUpPassword, `decide:${action}:${userId}`)
  return applyDecision(actor, userId, action)
}

/** Active non-owner accounts an owner may promote, plus current owners
 *  so the queue can show exactly who already holds owner authority.
 *  Only ever returned behind requireRole(["OWNER"]) at the route. */
export async function listPromotableUsers() {
  await verifyAuthSchema()
  const sql = database()
  return (await sql`SELECT id, name, email, role, created_at FROM workbench_users WHERE status = 'Active' AND role IN ('MANAGER', 'EMPLOYEE') AND must_change_password = FALSE ORDER BY created_at ASC LIMIT 100`) as Array<{ id: string; name: string; email: string; role: Role; created_at: string }>
}

export async function listOwners() {
  await verifyAuthSchema()
  const sql = database()
  return (await sql`SELECT id, name, email, created_at FROM workbench_users WHERE status = 'Active' AND role = 'OWNER' ORDER BY created_at ASC LIMIT 100`) as Array<{ id: string; name: string; email: string; created_at: string }>
}

/**
 * Option C equal-owner governance. Either Active OWNER may initiate
 * under identical rules (parity); every action requires step-up
 * password re-authentication by the acting owner, verified against
 * the DB row, and the SQL statements in lib/auth-flow.ts re-verify
 * actor/target/cap/cooling-off/countersign atomically with the
 * durable audit insert, each executed via runOwnerGovernance()
 * (advisory lock as a separate first transaction statement, so
 * the counts snapshot is taken after the lock wait). No
 * email-token, temporary-password or
 * self-service path to OWNER exists.
 *
 * Promotion is two-phase: promoteUserToOwner INITIATES (24h
 * cooling-off, bootstrap has no second owner to countersign --
 * step-up + cooling-off + notify-both + veto substitute, for GPT
 * ratification), executeOwnerPromotion executes after cooling-off
 * with fresh step-up. Demotion: initiateOwnerDemotion ->
 * countersignOwnerChange (other owner) -> executeOwnerDemotion.
 * Any owner may rejectOwnerChange (cancel/veto) during cooling-off.
 */
/**
 * Step-up re-authentication, bound to this call's action context
 * (#78 P2-3): the password is presented fresh for exactly one
 * action/target/request and verified against the DB row; FAILED
 * attempts are capped per actor (STEP_UP_MAX_ATTEMPTS per fixed
 * window, identical for both owners, successes released and never
 * counted) regardless of source IP, failures are durably audited
 * with actor+context, and hitting the cap notifies every owner via
 * the durable outbox. >72-byte input is refused (bcrypt truncation).
 */
async function verifyStepUp(actor: AuthUser, stepUpPassword: unknown, rawContext: string) {
  // Validate before constructing the DB client: an unauthorized actor
  // or unacceptable (>72-byte) password keeps the clean generic 403
  // even when DATABASE_URL is unset (GPT 8290521018 P3).
  if (!actor || actor.role !== "OWNER" || actor.status !== "Active")
    throw new AuthError("You are not authorized for this action", 403)
  if (!stepUpPasswordAcceptable(stepUpPassword))
    throw new AuthError("Step-up authentication required", 403)
  const sql = database()
  const result = await verifyStepUpFlow(actor, stepUpPassword, rawContext, {
    reserve: (actorId, attemptId) =>
      dbRateLimitReserveAttempt(`stepup:${actorId}`, STEP_UP_WINDOW_SECONDS, actorId, attemptId),
    release: (actorId, windowStart) => dbRateLimitRelease(`stepup:${actorId}`, windowStart),
    passwordHash: async (actorId) => {
      const rows = (await sql.query(STEP_UP_PASSWORD_HASH_SQL, [actorId])) as Array<{ password_hash: string }>
      return rows[0]?.password_hash ?? null
    },
    comparePassword: (password, hash) => bcrypt.compare(password, hash),
    // Audit failure propagates to the flow, which emits the
    // workbench-stepup-audit-failed operational signal; it is never
    // silently swallowed here.
    audit: async (actorId, action, context) => {
      await sql.query(STEP_UP_AUDIT_SQL, [randomUUID(), actorId, action, context])
    },
    notifyThreshold: async (_actorId, context) => {
      // Cap reached: alert every owner once (outbox-backed,
      // non-secret). Delivery counts are returned to the flow,
      // which signals zero/partial delivery (R546-1).
      return notifyOwnersAndTarget(actor, null,
        "Workbench step-up attempts blocked",
        `Step-up authentication for an owner account was blocked after repeated failed attempts (${context}). ` +
        "If this was not you, sign in and review owner governance immediately.")
    },
    // Fault budget keyed to the canonical MAIN window identity
    // (R551C-4/R551F-3): equivalent timestamp representations share
    // one budget, missing/invalid identity is rejected (never an
    // "unknown" alias), and expired per-window rows are cleaned up
    // in a bounded batch so they cannot accumulate without limit.
    reserveFault: async (actorId, mainWindowStart) => {
      const key = stepUpFaultBudgetKey(actorId, mainWindowStart)
      const reserved = await dbRateLimitReserve(key, STEP_UP_WINDOW_SECONDS)
      await cleanupExpiredRateLimits()
      // WB101: report the MAIN window identity this budget is
      // bound to (the fault row's own window_start is its first
      // fault instant); the flow canonically equality-checks it.
      return { count: reserved.count, windowStart: mainWindowStart }
    },
    attemptEvidence: (actorId, attemptId) =>
      dbRateLimitAttemptEvidence(actorId, attemptId),
    dummyHash: DUMMY_PASSWORD_HASH,
    logFailure: (actorId, context, reason) => console.error(JSON.stringify({
      event: "workbench-stepup-failed", actorId, context, reason })),
    logOperational: (event, actorId, context) => console.error(JSON.stringify({
      event, actorId, context })),
  })
  if (!result.ok)
    throw new AuthError(
      result.reason === "unauthorized"
        ? "You are not authorized for this action"
        : "Step-up authentication required", 403)
}

/**
 * Run ONE owner-governance statement under the governance advisory
 * lock (GPT P1, PR #74). The lock is a SEPARATE FIRST STATEMENT of
 * the Neon transaction and the governance statement is second:
 * under READ COMMITTED the governance statement's snapshot is
 * taken when it starts, i.e. only after any lock wait, so its
 * owner/live-request counts include every previously committed
 * governance transition. Folding the lock into the governance
 * statement as a CTE would snapshot the counts before the wait and
 * let concurrent statements both pass the cap-2 / last-owner
 * guards. pg_advisory_xact_lock is held until this transaction
 * commits or rolls back, serialising governance end to end.
 * Neon's transaction() submits both queries as one non-interactive
 * transaction; the sql.query() descriptors are lazy and are not
 * executed standalone. Returns the governance statement's rows.
 * This is the ONLY production path for the five governance
 * statements; OWNER_AUDIT_QUERY_SQL is a read and needs no lock.
 */
async function runOwnerGovernance<Row>(
  sql: ReturnType<typeof database>,
  text: string,
  params: string[],
): Promise<Row[]> {
  const results = await sql.transaction([
    sql.query(OWNER_GOVERNANCE_LOCK_SQL, []),
    sql.query(text, params),
  ])
  return results[1] as unknown as Row[]
}

/** Email every Active OWNER plus the target (case-insensitively
 * deduplicated, in parallel with per-recipient isolation, naming
 * the acting owner). Mail failure is reported, never faked, and
 * never rolls back a committed transition (M5). No token/secret
 * in these messages. */
async function notifyOwnersAndTarget(
  actor: AuthUser | null, targetEmail: string | null, subject: string, text: string,
) {
  // Post-commit notification (#78 P2-5): a mail/outbox failure is
  // reported in the counts and logged, never thrown -- the caller
  // must not misreport a committed transition as failed. Unsent
  // mail stays in the durable outbox for retryNotificationOutbox().
  // Callers that must not lose the alert (step-up threshold) check
  // the returned counts via the flow (R546-1).
  const body = actor
    ? `Acting owner: ${sanitizeDisplayName(actor.name)} (${actor.email}).\n\n${text}`
    : text
  return notifyOwnersAndTargetFlow({
    listOwnerEmails: async () => {
      const sql = database()
      const owners = (await sql`SELECT email FROM workbench_users WHERE role = 'OWNER' AND status = 'Active' ORDER BY created_at ASC`) as Array<{ email: string }>
      return owners.map((o) => o.email)
    },
    fallbackEmails: actor ? [actor.email] : [],
    // Durable incomplete-recipient obligation (R551F-1): retry
    // worker re-derives owners and recovers whoever fallback missed.
    persistIncompleteObligation: async (eventId) => {
      const sql = database()
      const rows = (await sql.query(NOTIFICATION_OWNER_OBLIGATION_INSERT_SQL,
        [eventId, subject, body, eventId])) as unknown[]
      return rows.length === 1
    },
    persistFallbackObligation: async (eventId) => {
      const sql = database()
      const rows = (await sql.query(
        NOTIFICATION_OWNER_OBLIGATION_FALLBACK_INSERT_SQL,
        [eventId, subject, body])) as unknown[]
      return rows.length === 1
    },
    // Release the initial-flow fence once sends settle (R571P-4).
    completeIncompleteObligation: async (eventId) => {
      const sql = database()
      const rows = (await sql.query(NOTIFICATION_OWNER_OBLIGATION_RELEASE_SQL,
        [eventId])) as unknown[]
      return rows.length === 1
    },
    sendToRecipient: (to, eventId) =>
      sendViaOutbox("owner-change", to, subject, body, eventId),
    onFailure: () => console.error(JSON.stringify(
      { event: "workbench-notify-failed", kind: "owner-change" })),
    onObligationPersistFailure: () => console.error(JSON.stringify(
      { event: "workbench-notify-failed-terminal", kind: "owner-change",
        reason: "obligation-persist-failed-terminal" })),
  }, targetEmail)
}

/**
 * Outbox retry worker (#78 P2-5, #82 successor): claim due
 * pending/failed non-secret mail under a fenced lease (owner-change
 * first, backoff + dead-letter at the cap), resend with the stable
 * outbox idempotency key, finalize fenced by claim token. Each row
 * is isolated: one poison/hung row never blocks the rest, and an
 * unknown kind dead-letters instead of being coerced. NOT invoked
 * from the governance read (a hung provider must not hang veto
 * discovery); scheduling a dedicated production cron/operator run
 * remains an owner/Buchiki manual step.
 */
export async function retryNotificationOutbox(limit = 20) {
  await verifyAuthSchema()
  await cleanupExpiredRateLimits()
  const sql = database()
  const claimToken = randomUUID()
  const claimed = (await sql.query(NOTIFICATION_OUTBOX_CLAIM_SQL,
    [normalizeRetryLimit(limit), claimToken])) as Array<{
      id: string; kind: string; recipient: string; subject: string; body: string
    created_at: string; event_id: string | null
    }>
  let sent = 0
  let dead = 0
  await Promise.all(claimed.map(async (row) => {
    try {
      if (row.recipient === OWNER_OBLIGATION_RECIPIENT) {
        // Incomplete-owner obligation (R551F-1): re-derive the
        // current owner set and enqueue/send to every owner the
        // fallback missed; requeue (no dead-letter) while the
        // owner set still cannot be derived.
        // Legacy NULL/malformed event identity (R571P-2): assign
        // a durable UUID under the claim fence on first claim so
        // coverage and recovery rows bind to one stable event.
        let eventId = row.event_id
        if (!isCanonicalEventId(eventId)) {
          const assigned = (await sql.query(
            NOTIFICATION_OWNER_OBLIGATION_ASSIGN_EVENT_SQL,
            [row.id, claimToken,
             isCanonicalEventId(row.id) ? row.id : randomUUID()])) as Array<{ event_id: string }>
          if (assigned.length !== 1 || !isCanonicalEventId(assigned[0].event_id)) {
            console.error(JSON.stringify({
              event: "workbench-notify-failed", kind: "owner-obligation",
              reason: "event-assign-fenced" }))
            return
          }
          eventId = assigned[0].event_id
        }
        const recovery = await recoverOwnerObligationFlow({
          listOwnerEmails: async () => {
            const owners = (await sql`SELECT email FROM workbench_users WHERE role = 'OWNER' AND status = 'Active' ORDER BY created_at ASC`) as Array<{ email: unknown }>
            return owners.map((o) => o.email)
          },
          coveredRecipients: async () => {
            const covered = (await sql.query(NOTIFICATION_OWNER_COVERED_SQL,
              [eventId])) as Array<{ recipient: unknown }>
            return covered.map((c) => c.recipient)
          },
          inFlightRecipients: async () => {
            const inFlight = (await sql.query(NOTIFICATION_OWNER_INFLIGHT_SQL,
              [eventId])) as Array<{ recipient: unknown }>
            return inFlight.map((c) => c.recipient)
          },
          sendToRecipient: (to, signal) =>
            sendViaOutbox("owner-change", to, row.subject, row.body, eventId, signal),
          onFailure: () => console.error(JSON.stringify(
            { event: "workbench-notify-failed", kind: "owner-obligation" })),
        })
        if (recovery.complete) {
          const done = (await sql.query(NOTIFICATION_OUTBOX_FINALIZE_SQL,
            [row.id, claimToken, "sent", null])) as unknown[]
          if (done.length > 0) sent += 1
        } else {
          await sql.query(NOTIFICATION_OWNER_OBLIGATION_REQUEUE_SQL,
            [row.id, claimToken, "owner-set-unavailable"])
        }
        return
      }
      if (!isNotificationOutboxKind(row.kind)) {
        const done = (await sql.query(NOTIFICATION_OUTBOX_FINALIZE_SQL,
          [row.id, claimToken, "dead", "unknown-kind"])) as unknown[]
        if (done.length > 0) dead += 1
        return
      }
      const result = await sendEmail(row.kind, row.recipient, row.subject, row.body,
        { idempotencyKey: providerIdempotencyKeyForOutboxRow(row.id) })
      const done = (await sql.query(NOTIFICATION_OUTBOX_FINALIZE_SQL,
        [row.id, claimToken, result.sent ? "sent" : "failed",
         result.reason ?? null])) as Array<{ status: string }>
      if (done.length === 0) {
        console.error(JSON.stringify({
          event: "workbench-notify-failed", kind: row.kind, reason: "outbox-finalize-fenced" }))
      } else if (result.sent) sent += 1
      else if (done[0].status === "dead") dead += 1
    } catch {
      // Leave the lease to expire; the row stays claimable and the
      // attempt is not burned by this worker's failure.
      console.error(JSON.stringify({ event: "workbench-notify-failed", kind: "outbox-retry" }))
    }
  }))
  return { claimed: claimed.length, sent, dead }
}

async function initiateOwnerChange(
  actor: AuthUser, userId: string, kind: "promote" | "demote", stepUpPassword: unknown,
) {
  if (!validId(userId)) throw new Error("This owner change cannot be initiated.")
  await verifyAuthSchema()
  await verifyStepUp(actor, stepUpPassword, `${kind}-initiate:${userId}`)
  const sql = database()
  const requestId = randomUUID()
  const rows = await runOwnerGovernance<OwnerChangeInitiateRow>(sql, OWNER_CHANGE_INITIATE_SQL,
    [requestId, randomUUID(), actor.id, userId, kind, randomUUID()])
  const row = rows[0]
  if (!row || !row.initiated) {
    if (row && !row.actor_is_owner) throw new AuthError("You are not authorized for this action", 403)
    throw new Error("This owner change cannot be initiated.")
  }
  const verb = kind === "promote" ? "promotion to owner" : "demotion from owner"
  const mail = signalGovernanceNotify(await notifyOwnersAndTarget(actor, row.target_email,
    `Workbench owner ${verb} initiated`,
    `An owner initiated a ${verb} for ${sanitizeDisplayName(row.target_name ?? "")}. ` +
      `It cannot take effect for 24 hours${kind === "demote" ? " and requires the other owner to countersign" : ""}. ` +
      `Any owner may reject it during the cooling-off period. If you did not expect this, sign in and reject it immediately.`,
  ), "owner-governance")
  return {
    requestId, kind, status: "pending" as const,
    notBefore: safeIsoTimestamp(row.not_before),
    expiresAt: safeIsoTimestamp(row.expires_at),
    emailRecipients: mail.recipients, emailsSent: mail.sent,
    emailIncomplete: notifyDeliveryIncomplete(mail),
  }
}

/** Signal incomplete governance delivery at every caller
 * (R551C-3); committed transition is never misreported as failed. */
function signalGovernanceNotify(
  mail: { recipients: number; sent: number; incomplete?: boolean }, context: string,
) {
  if (notifyDeliveryIncomplete(mail))
    console.error(JSON.stringify({
      event: "workbench-governance-notify-incomplete", context,
      recipients: mail.recipients, sent: mail.sent }))
  return mail
}

/** Initiate promotion (phase 1). Execution is a separate guarded call. */
export async function promoteUserToOwner(actor: AuthUser, userId: string, stepUpPassword?: unknown) {
  return initiateOwnerChange(actor, userId, "promote", stepUpPassword)
}

export async function initiateOwnerDemotion(actor: AuthUser, userId: string, stepUpPassword?: unknown) {
  return initiateOwnerChange(actor, userId, "demote", stepUpPassword)
}

export async function countersignOwnerChange(actor: AuthUser, requestId: string, stepUpPassword?: unknown) {
  if (!validId(requestId)) throw new Error("This owner change cannot be countersigned.")
  await verifyAuthSchema()
  await verifyStepUp(actor, stepUpPassword, `demote-countersign:${requestId}`)
  const sql = database()
  const rows = await runOwnerGovernance<{ actor_is_owner: boolean; countersigned: boolean; target_id: string | null; target_name: string | null; target_email: string | null }>(
    sql, OWNER_CHANGE_COUNTERSIGN_SQL, [requestId, randomUUID(), actor.id, randomUUID()])
  const row = rows[0]
  if (!row?.countersigned) {
    if (row && !row.actor_is_owner) throw new AuthError("You are not authorized for this action", 403)
    throw new Error("This owner change cannot be countersigned.")
  }
  const mail = signalGovernanceNotify(await notifyOwnersAndTarget(actor, row.target_email,
    "Workbench owner demotion countersigned",
    `The other owner countersigned a pending owner demotion of ${sanitizeDisplayName(row.target_name ?? "")} (request ${requestId}). ` +
    "It can only execute after the 24-hour cooling-off period, and any owner may still reject it before execution."), "owner-governance")
  return { requestId, status: "countersigned" as const, emailRecipients: mail.recipients, emailsSent: mail.sent, emailIncomplete: notifyDeliveryIncomplete(mail) }
}

export async function rejectOwnerChange(actor: AuthUser, requestId: string, stepUpPassword?: unknown) {
  if (!validId(requestId)) throw new Error("This owner change cannot be rejected.")
  await verifyAuthSchema()
  await verifyStepUp(actor, stepUpPassword, `request-reject:${requestId}`)
  const sql = database()
  const rows = await runOwnerGovernance<{ actor_is_owner: boolean; rejected: boolean; target_id: string | null; kind: string | null; target_name: string | null; target_email: string | null }>(
    sql, OWNER_CHANGE_REJECT_SQL, [requestId, randomUUID(), actor.id, randomUUID()])
  const row = rows[0]
  if (!row?.rejected) {
    if (row && !row.actor_is_owner) throw new AuthError("You are not authorized for this action", 403)
    throw new Error("This owner change cannot be rejected.")
  }
  const mail = signalGovernanceNotify(await notifyOwnersAndTarget(actor, row.target_email,
    "Workbench owner change rejected",
    `A pending owner ${row.kind === "demote" ? "demotion" : "promotion"} of ${sanitizeDisplayName(row.target_name ?? "")} (request ${requestId}) was rejected and will not take effect.`), "owner-governance")
  return { requestId, status: "rejected" as const, emailRecipients: mail.recipients, emailsSent: mail.sent, emailIncomplete: notifyDeliveryIncomplete(mail) }
}

export async function executeOwnerPromotion(
  actor: AuthUser, userId: string, requestId: string, stepUpPassword?: unknown,
) {
  if (!validId(userId) || !validId(requestId))
    throw new Error("This account cannot be promoted to owner.")
  await verifyAuthSchema()
  await verifyStepUp(actor, stepUpPassword, `promote-execute:${requestId}:${userId}`)
  const sql = database()
  const rows = await runOwnerGovernance<OwnerPromotionRow>(sql, OWNER_PROMOTION_SQL,
    [actor.id, userId, requestId, randomUUID(), randomUUID()])
  const row = rows[0]
  if (!row?.promoted) {
    if (row && !row.actor_is_owner) throw new AuthError("You are not authorized for this action", 403)
    throw new Error("This account cannot be promoted to owner.")
  }
  const mail = signalGovernanceNotify(await notifyOwnersAndTarget(actor, row.target_email,
    "Workbench owner promotion executed",
    `Hi ${sanitizeDisplayName(row.target_name ?? "")}, your Workbench account now has owner access, equal to the other owner. ` +
      `All previous sessions were revoked. Sign in with your previous password and the emailed one-time code; ` +
    `you must set a new password before any owner access is granted. ` +
      `If you did not expect this, tell the other owner immediately.`), "owner-governance")
  return {
    status: "Active" as const, role: "OWNER" as const, promoted: true,
    alreadyOwner: false, emailRecipients: mail.recipients, emailsSent: mail.sent,
    emailIncomplete: notifyDeliveryIncomplete(mail),
    emailSent: mail.sent > 0,
  }
}

export async function executeOwnerDemotion(
  actor: AuthUser, userId: string, requestId: string, stepUpPassword?: unknown,
) {
  if (!validId(userId) || !validId(requestId))
    throw new Error("This account cannot be demoted from owner.")
  await verifyAuthSchema()
  await verifyStepUp(actor, stepUpPassword, `demote-execute:${requestId}:${userId}`)
  const sql = database()
  const rows = await runOwnerGovernance<OwnerPromotionRow & { demoted: boolean }>(sql, OWNER_DEMOTION_SQL,
    [actor.id, userId, requestId, randomUUID(), randomUUID()])
  const row = rows[0]
  if (!row?.demoted) {
    if (row && !row.actor_is_owner) throw new AuthError("You are not authorized for this action", 403)
    throw new Error("This account cannot be demoted from owner.")
  }
  const mail = signalGovernanceNotify(await notifyOwnersAndTarget(actor, row.target_email,
    "Workbench owner demotion executed",
    "An owner account was demoted to manager after countersign and cooling-off. All its sessions were revoked; sign in again with your own password. If you did not expect this, tell the remaining owner immediately."), "owner-governance")
  return {
    status: "Active" as const, role: "MANAGER" as const, demoted: true,
    emailRecipients: mail.recipients, emailsSent: mail.sent,
    emailIncomplete: notifyDeliveryIncomplete(mail),
  }
}

/** Live owner-change requests + bounded audit, OWNER route only. */
export async function listOwnerGovernance(
  actor: AuthUser,
  cursor?: { createdAt: string; id: string } | null,
) {
  if (!actor || actor.role !== "OWNER" || actor.status !== "Active")
    throw new AuthError("You are not authorized for this action", 403)
  await verifyAuthSchema()
  // No outbox retry here: veto discovery must never wait on a mail
  // provider or poison rows (R496-2). Retry is cron/operator-run.
  const sql = database()
  const requests = (await sql`SELECT id, kind, initiator_id, target_id, countersigner_id, status, not_before, expires_at, created_at FROM workbench_owner_change_requests WHERE status IN ('pending', 'countersigned') ORDER BY created_at ASC`) as unknown[]
  // Keyset pagination: fetch one extra row so truncation is never
  // silent -- nextCursor is non-null exactly when more audit exists.
  const page = (await sql.query(OWNER_AUDIT_QUERY_SQL,
    [actor.id, 51, cursor?.createdAt ?? null, cursor?.id ?? null])) as Array<{ id: string; created_at: string }>
  const audit = page.slice(0, 50)
  const { nextCursor, cursorInvalid } = ownerAuditNextCursor(page, 50)
  if (cursorInvalid) console.error(JSON.stringify(
    { event: "workbench-audit-cursor-invalid" }))
  return { requests, audit, nextCursor, auditCursorInvalid: cursorInvalid }
}

export async function getSession(): Promise<AuthSession | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value
  if (!token) return null
  await verifyAuthSchema()
  const sql = database()
  const rows = (await sql`SELECT u.id, u.name, u.email, u.role, u.status, s.expires_at FROM workbench_sessions s JOIN workbench_users u ON u.id = s.user_id WHERE s.token_hash = ${hashToken(token)} AND s.expires_at > NOW() AND u.status = 'Active' AND u.must_change_password = FALSE LIMIT 1`) as Array<UserRow & { expires_at: string }>
  const row = rows[0]
  if (!row) {
    const cookieStore = await cookies()
    cookieStore.delete(SESSION_COOKIE)
    return null
  }
  const expiresAt = safeIsoTimestamp(row.expires_at)
  if (!expiresAt) return null
  return { user: toUser(row), expiresAt }
}

export async function destroySession() {
  const cookieStore = await cookies()
  const token = cookieStore.get(SESSION_COOKIE)?.value
  if (token && process.env.DATABASE_URL) {
    try {
      await verifyAuthSchema()
      const sql = database()
      await sql`DELETE FROM workbench_sessions WHERE token_hash = ${hashToken(token)}`
    } catch {
      // Logout must always clear the cookie, even if the schema is not
      // migrated yet or the DB is unreachable; the orphaned session row
      // still expires on its own and getSession fails closed meanwhile.
      console.error(JSON.stringify({ event: "workbench-logout-session-delete-failed" }))
    }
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
 * Complete a password reset for one explicit purpose. The token row's
 * persisted purpose must match `expectedPurpose` and the account state
 * is re-checked at consumption (passwordResetRejection), so
 * cross-purpose tokens and post-issuance state changes are rejected.
 * Consumes the single-use challenge atomically, replaces the password
 * hash, clears must_change_password, and invalidates sessions, OTPs
 * and every outstanding reset token of either purpose (the password
 * just changed, so no earlier token may remain usable). No session is
 * issued: sign in normally with the new password + emailed code.
 */
export async function changePasswordWithResetToken(
  resetToken: string,
  newPassword: string,
  expectedPurpose: PasswordResetPurpose,
) {
  const policyError = validateNewPassword(newPassword)
  if (policyError) throw new Error(policyError)
  await verifyAuthSchema()
  const sql = database()
  const rows = (await sql`SELECT r.id, r.user_id, r.purpose, r.expires_at, r.used_at, u.password_hash, u.must_change_password, u.status, u.role
    FROM workbench_password_resets r JOIN workbench_users u ON u.id = r.user_id
    WHERE r.token_hash = ${hashToken(resetToken)} LIMIT 1`) as Array<{
    id: string; user_id: string; purpose: string; expires_at: string; used_at: string | null
    password_hash: string; must_change_password: boolean; status: AccountStatus; role: Role
  }>
  const row = rows[0]
  if (!row) throw new Error("This password-change step expired. Sign in again.")
  const rejection = passwordResetRejection({
    expiresAtMs: new Date(row.expires_at).getTime(),
    used: row.used_at !== null,
    mustChangePassword: row.must_change_password,
    status: row.status,
    purpose: row.purpose,
    expectedPurpose,
  })
  if (rejection) throw new Error(rejection)
  if (await bcrypt.compare(newPassword, row.password_hash))
    throw new Error("Choose a password different from your current password.")
  const passwordHash = await hashPassword(newPassword)
  // Q1f: claim + atomic account-state re-check + cleanup are the
  // single PASSWORD_RESET_COMPLETION_SQL statement. If the state
  // flipped after the read above, the token was already used, or
  // the purpose mismatches, it matches nothing, consumes nothing
  // and the reset fails closed with one generic message.
  const updated = (await sql.query(PASSWORD_RESET_COMPLETION_SQL,
    [passwordHash, row.user_id, row.must_change_password, row.role, row.id, expectedPurpose])) as unknown[]
  if (updated.length === 0) throw new Error("This password-change step was already used or is no longer available. Sign in again.")
  return { passwordChanged: true as const }
}

/**
 * Forgot password: email a single-use reset link to the account address.
 * Always resolves the same way whether or not an active account exists
 * (no enumeration); the route returns one generic message. The token
 * rides in the URL fragment so it is not sent to servers in request
 * lines/logs. Owner approval/access controls are unchanged: only
 * existing Active accounts can reset, and no session is issued.
 */
export async function requestPasswordReset(email: string) {
  const row = await findUserByEmail(email)
  if (!forgotPasswordEligible(row ? { status: row.status, mustChangePassword: row.must_change_password } : null) || !emailConfigured()) return
  let origin: string
  try {
    // Validate before invalidating/minting any reset token: a
    // misconfigured base URL must not burn the existing token or
    // mint one whose link points at the wrong host. Generic
    // resolution either way (no enumeration).
    origin = baseUrl()
  } catch {
    console.error(JSON.stringify({ event: "workbench-auth-config", reason: "base-url-invalid" }))
    return
  }
  const sql = database()
  const resetToken = randomBytes(32).toString("base64url")
  const resetId = randomUUID()
  // Q1c/Q1e: guarded mint (snapshot role, Active, not must-change)
  // folding in prior FORGOT_PASSWORD invalidation. A promotion after
  // the eligibility read mints/invalidates nothing; generic return.
  const minted = (await sql.query(FORGOT_RESET_MINT_SQL,
    [resetId, row.id, hashToken(resetToken), new Date(Date.now() + PASSWORD_RESET_TTL_MS), row.role, row.password_hash])) as unknown[]
  if (minted.length === 0) return
  const msg = emailMessages.passwordReset(`${origin}/reset-password#token=${resetToken}`)
  // R571V-3: a throwing send must not leave a live unmailed
  // token (enumeration oracle / usable secret nobody received);
  // kill exactly the minted token on failure OR throw, and
  // resolve generically either way.
  await sendResetMailOrKillFlow({
    send: () => sendEmail("password-reset", row.email, msg.subject, msg.text),
    killToken: async () => {
      const killed = (await sql`UPDATE workbench_password_resets SET used_at = NOW() WHERE id = ${resetId} AND used_at IS NULL RETURNING id`) as unknown[]
      return killed.length === 1
    },
    verifyTokenDead: async () => {
      const rows = (await sql`SELECT used_at, expires_at FROM workbench_password_resets WHERE id = ${resetId}`) as Array<{ used_at: unknown; expires_at: unknown }>
      if (rows.length !== 1) return true
      const exp = rows[0].expires_at instanceof Date
        ? rows[0].expires_at.getTime() : Date.parse(String(rows[0].expires_at))
      return rows[0].used_at !== null && rows[0].used_at !== undefined ||
        (Number.isFinite(exp) && exp <= Date.now())
    },
    killTokenFallback: async () => {
      const killed = (await sql.query(RESET_KILL_FALLBACK_SQL,
        [row.id, resetId])) as unknown[]
      return killed.length >= 1
    },
    onFailure: (reason) => console.error(JSON.stringify(
      { event: "workbench-notify-failed-terminal", kind: "password-reset", reason })),
  })
}

