import { createHash, createHmac, randomInt, timingSafeEqual } from "node:crypto"

/** Pure, unit-testable helpers for sign-up approval + email OTP. No secrets here. */

export type AccountStatus = "Active" | "Pending" | "Rejected" | "Disabled"

export const SIGNUP_GENERIC_MESSAGE =
  "If this email can be registered, your request is now pending owner approval. You will be emailed once a decision is made."

export function canLogin(status: string): boolean {
  return status === "Active"
}

export function validateSignup(name: string, email: string, password: string): string | null {
  if (!name.trim() || name.trim().length > 120) return "Enter your name."
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || email.trim().length > 254)
    return "Enter a valid email address."
  if (password.length < 10 || password.length > 200)
    return "Password must be at least 10 characters."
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

export function generateOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0")
}

/** OTPs are stored only as a salted hash (salt = challenge id). */
export function hashOtp(challengeId: string, code: string): string {
  return createHash("sha256").update(`${challengeId}:${code}`).digest("hex")
}

export function otpMatches(challengeId: string, code: string, storedHash: string): boolean {
  const given = Buffer.from(hashOtp(challengeId, code), "hex")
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
  const bucket = buckets.get(key)
  if (!bucket || bucket.resetAt <= nowMs) {
    buckets.set(key, { count: 1, resetAt: nowMs + windowMs })
    return false
  }
  bucket.count += 1
  return bucket.count > limit
}
