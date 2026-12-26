import assert from "node:assert/strict"
import test from "node:test"
import {
  canLogin, clientIp, generateOtp, hashOtp, originAllowed, otpMatches, otpRejection,
  passwordResetRejection, rateLimited, sanitizeDisplayName, signApprovalToken, validateNewPassword, validateSignup, PASSWORD_MIN_LENGTH,
  verifyApprovalToken, SIGNUP_GENERIC_MESSAGE, OTP_MAX_ATTEMPTS, otpPurposeEligible, isOtpPurpose,
} from "../lib/auth-flow.ts"

const secret = "test-secret-not-a-real-credential"

test("approval token verifies, tampering and expiry fail", () => {
  const exp = Date.now() + 60_000
  const token = signApprovalToken({ userId: "USR-1", action: "approve", nonce: "n1", exp }, secret)
  assert.equal(verifyApprovalToken(token, secret)?.action, "approve")
  assert.equal(verifyApprovalToken(token, "wrong-secret"), null)
  const [body, sig] = token.split(".")
  const forged = Buffer.from(JSON.stringify({ userId: "USR-1", action: "reject", nonce: "n1", exp })).toString("base64url")
  assert.equal(verifyApprovalToken(`${forged}.${sig}`, secret), null)
  assert.equal(verifyApprovalToken(token, secret, exp + 1), null)
  assert.equal(verifyApprovalToken("garbage", secret), null)
  assert.ok(body.length > 0)
})

test("only Active accounts can log in", () => {
  assert.equal(canLogin("Active"), true)
  assert.equal(canLogin("Pending"), false)
  assert.equal(canLogin("Rejected"), false)
  assert.equal(canLogin("Disabled"), false)
  assert.equal(canLogin("Unverified"), false)
})

test("OTP is 6 digits, hashed, and matches only the right code/challenge", () => {
  const code = generateOtp()
  assert.match(code, /^\d{6}$/)
  const hash = hashOtp("challenge-1", code, secret)
  assert.notEqual(hash, code)
  assert.equal(otpMatches("challenge-1", code, hash, secret), true)
  assert.equal(otpMatches("challenge-2", code, hash, secret), false)
  assert.equal(otpMatches("challenge-1", code === "000000" ? "000001" : "000000", hash, secret), false)
  // DB leak alone cannot verify guesses: wrong/absent server secret fails.
  assert.equal(otpMatches("challenge-1", code, hash, "attacker-guessed-secret"), false)
  assert.equal(otpMatches("challenge-1", code, hash, ""), false)
  assert.notEqual(hashOtp("challenge-1", code, secret), hashOtp("challenge-1", code, "other-secret"))
})

test("OTP expiry, attempts, and single-use rejection", () => {
  const now = Date.now()
  assert.equal(otpRejection({ expiresAtMs: now + 1000, attempts: 0, consumed: false }, now), null)
  assert.match(otpRejection({ expiresAtMs: now - 1, attempts: 0, consumed: false }, now)!, /expired/)
  assert.match(otpRejection({ expiresAtMs: now + 1000, attempts: OTP_MAX_ATTEMPTS, consumed: false }, now)!, /Too many/)
  assert.match(otpRejection({ expiresAtMs: now + 1000, attempts: 0, consumed: true }, now)!, /already used/)
})

test("signup validation and generic message leak nothing", () => {
  assert.equal(validateSignup("A User", "a@example.com", "long-enough-password"), null)
  assert.ok(validateSignup("", "a@example.com", "long-enough-password"))
  assert.ok(validateSignup("A", "not-an-email", "long-enough-password"))
  assert.ok(validateSignup("A", "a@example.com", "short"))
  assert.doesNotMatch(SIGNUP_GENERIC_MESSAGE, /already|exists|taken/i)
})

test("rate limiter blocks after the limit within the window", () => {
  const key = `test-${Date.now()}`
  assert.equal(rateLimited(key, 2, 60_000), false)
  assert.equal(rateLimited(key, 2, 60_000), false)
  assert.equal(rateLimited(key, 2, 60_000), true)
})

test("clientIp trusts platform headers, not spoofable x-forwarded-for", () => {
  const h = (map: Record<string, string>) => ({ get: (n: string) => map[n] ?? null })
  assert.equal(clientIp(h({ "x-vercel-forwarded-for": "1.2.3.4, 5.6.7.8", "x-forwarded-for": "9.9.9.9" })), "1.2.3.4")
  assert.equal(clientIp(h({ "x-real-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9" })), "1.2.3.4")
  assert.equal(clientIp(h({ "x-forwarded-for": "9.9.9.9" })), "unknown")
  assert.equal(clientIp(h({})), "unknown")
})

test("sanitizeDisplayName strips newline/header injection; origin check", () => {
  assert.equal(sanitizeDisplayName("Evil\r\nBcc: x@y.z"), "Evil Bcc: x@y.z")
  const h = (map: Record<string, string>) => ({ get: (n: string) => map[n] ?? null })
  assert.equal(originAllowed(h({ origin: "https://workbench.example.test", host: "workbench.example.test" })), true)
  assert.equal(originAllowed(h({ origin: "https://evil.example.test", host: "workbench.example.test" })), false)
  assert.equal(originAllowed(h({ host: "workbench.example.test" })), true)
})

test("passwords over bcrypt 72-byte limit are rejected", () => {
  assert.ok(validateSignup("A", "a@example.com", "x".repeat(73)))
  assert.equal(validateSignup("A", "a@example.com", "x".repeat(72)), null)
})

test("forced reset: policy and challenge gates", () => {
  const now = Date.now()
  const live = {
    expiresAtMs: now + 60_000, used: false, mustChangePassword: true, status: "Active",
    purpose: "FORCED_FIRST_LOGIN", expectedPurpose: "FORCED_FIRST_LOGIN" as const,
  }
  assert.equal(passwordResetRejection(live, now), null)
  assert.match(passwordResetRejection({ ...live, used: true }, now)!, /already used/)
  assert.match(passwordResetRejection({ ...live, expiresAtMs: now - 1 }, now)!, /expired/)
  // Cross-purpose: a FORGOT_PASSWORD token cannot satisfy the forced
  // flow and a FORCED_FIRST_LOGIN token cannot satisfy forgot flow.
  assert.match(passwordResetRejection({ ...live, purpose: "FORGOT_PASSWORD" }, now)!, /not valid for this flow/)
  const forgot = { ...live, mustChangePassword: false, purpose: "FORGOT_PASSWORD", expectedPurpose: "FORGOT_PASSWORD" as const }
  assert.equal(passwordResetRejection(forgot, now), null)
  assert.match(passwordResetRejection({ ...forgot, purpose: "FORCED_FIRST_LOGIN" }, now)!, /not valid for this flow/)
  // Account state changed after issuance: forced token whose flag was
  // cleared, and forgot token whose account entered forced change,
  // are both rejected at consumption even with matching purpose.
  assert.match(passwordResetRejection({ ...live, mustChangePassword: false }, now)!, /not required/)
  assert.match(passwordResetRejection({ ...forgot, mustChangePassword: true }, now)!, /not available/)
  assert.match(passwordResetRejection({ ...live, status: "Disabled" }, now)!, /not available/)
  assert.match(passwordResetRejection({ ...live, status: "Pending" }, now)!, /not available/)
  assert.equal(validateNewPassword("a-permanent-password"), null)
  assert.equal(PASSWORD_MIN_LENGTH, 10)
  assert.equal(validateSignup("A", "a@example.com", "x".repeat(9)) !== null, true)
  assert.equal(validateSignup("A", "a@example.com", "x".repeat(10)), null)
  assert.ok(validateNewPassword("x".repeat(9)))
  assert.equal(validateNewPassword("x".repeat(10)), null)
  assert.equal(validateNewPassword("x".repeat(11)), null)
  assert.ok(validateNewPassword("x".repeat(73)))
})

test("OTP purpose eligibility: signup verify only Unverified, login only Active", () => {
  assert.equal(otpPurposeEligible("SIGNUP_VERIFY", "Unverified"), true)
  assert.equal(otpPurposeEligible("SIGNUP_VERIFY", "Pending"), false)
  assert.equal(otpPurposeEligible("SIGNUP_VERIFY", "Active"), false)
  assert.equal(otpPurposeEligible("LOGIN", "Active"), true)
  assert.equal(otpPurposeEligible("LOGIN", "Unverified"), false)
  assert.equal(otpPurposeEligible("LOGIN", "Pending"), false)
  assert.equal(isOtpPurpose("SIGNUP_VERIFY"), true)
  assert.equal(isOtpPurpose("FORGOT_PASSWORD"), false)
  assert.match(SIGNUP_GENERIC_MESSAGE, /pending owner approval/)
})
