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
