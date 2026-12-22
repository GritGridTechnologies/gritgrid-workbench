import assert from "node:assert/strict"
import test from "node:test"
import {
  canLogin, generateOtp, hashOtp, otpMatches, otpRejection, rateLimited,
  signApprovalToken, validateSignup, verifyApprovalToken,
  SIGNUP_GENERIC_MESSAGE, OTP_MAX_ATTEMPTS,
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
})

test("OTP is 6 digits, hashed, and matches only the right code/challenge", () => {
  const code = generateOtp()
  assert.match(code, /^\d{6}$/)
  const hash = hashOtp("challenge-1", code)
  assert.notEqual(hash, code)
  assert.equal(otpMatches("challenge-1", code, hash), true)
  assert.equal(otpMatches("challenge-2", code, hash), false)
  assert.equal(otpMatches("challenge-1", code === "000000" ? "000001" : "000000", hash), false)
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
