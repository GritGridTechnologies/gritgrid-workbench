/**
 * Non-production end-to-end auth/email harness.
 *
 * Runs the REAL lib/auth-server.ts journeys (sign-up -> owner approval
 * -> password + emailed OTP login -> session; rejection; seeded-owner
 * forced password reset; OTP expiry/replay/cooldown; email-failure
 * fail-closed) against a disposable in-process Postgres (PGlite WASM)
 * with the canonical migration applied, and a mocked Resend transport
 * (global fetch capture) that records every message the production
 * email code tries to send.
 *
 * Substituted seams (see module-hooks.mjs): Neon HTTP transport ->
 * PGlite, next/headers cookies -> in-process jar, server-only -> no-op,
 * Resend HTTPS -> fetch capture. Everything else is production code.
 *
 * What this does NOT prove: real Resend domain verification/delivery,
 * Neon transport, production env values, or the deployed dashboard.
 * See docs/e2e-auth-email-harness.md.
 *
 * Run: npm run test:e2e
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { register } from "node:module"
import { randomUUID } from "node:crypto"
import test, { before, after } from "node:test"
import bcrypt from "bcryptjs"
import { PGlite } from "@electric-sql/pglite"
// @ts-expect-error plain-JS helpers shared with the operator scripts
import { OWNER_GOVERNANCE_LOCK_SQL, buildBootstrapOwnersInsertSql, generateTemporaryPassword, parseSeedEmails, decideBootstrapSeed } from "../../scripts/owner-provisioning.mjs"

register("./module-hooks.mjs", import.meta.url)

// Test-only configuration. No real credential, domain, or database is
// contacted: DATABASE_URL is never dialled (transport stub) and the
// Resend key is a fake captured by the fetch mock below.
process.env.DATABASE_URL = "postgres://disposable.invalid/workbench_e2e"
process.env.RESEND_API_KEY = "re_test_fake_key_not_a_credential"
process.env.WORKBENCH_EMAIL_FROM = "GritGrid Workbench <no-reply@example.test>"
process.env.WORKBENCH_AUTH_SECRET = "e2e-test-secret-at-least-32-characters-long"
process.env.WORKBENCH_BASE_URL = "https://workbench.example.test"

type SentEmail = { to: string[]; subject: string; text: string }
const sentEmails: SentEmail[] = []
let emailTransportFails = false
const realFetch = globalThis.fetch
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  assert.equal(String(url), "https://api.resend.com/emails", "only Resend API may be called")
  const body = JSON.parse(String(init?.body)) as SentEmail & { from: string }
  assert.match(body.from, /example\.test/)
  if (emailTransportFails) return new Response("provider error", { status: 500 })
  sentEmails.push({ to: body.to, subject: body.subject, text: body.text })
  return new Response(JSON.stringify({ id: "mock-email-id" }), { status: 200 })
}) as typeof fetch

const cookieJar = ((globalThis as any).__e2eCookieJar ??= new Map<string, string>())
let db: PGlite
let auth: typeof import("../../lib/auth-server.ts")

const emailsTo = (to: string) => sentEmails.filter((m) => m.to.includes(to))
const lastEmailTo = (to: string) => emailsTo(to).at(-1)
function otpFromEmail(to: string): string {
  const match = lastEmailTo(to)?.text.match(/code is (\d{6})/)
  assert.ok(match, `OTP email to ${to} must contain a 6-digit code`)
  return match[1]
}
function approvalMailIsQueueOnly() {
  // Bearer links retired: every Active OWNER row is notified with a
  // queue link only, carrying no decision authority.
  for (const owner of ["existing-owner@example.test", "seeded-owner@example.test"]) {
    const mail = lastEmailTo(owner)
    assert.ok(mail, `approval-request email to ${owner} must be captured`)
    assert.match(mail.text, /pending-approvals queue/)
    assert.doesNotMatch(mail.text, /approve\?token=/)
  }
}
async function existingOwnerActor() {
  const row = await userRow("existing-owner@example.test")
  return { id: row.id, name: "Existing Owner", email: "existing-owner@example.test",
    role: "OWNER" as const, status: "Active" as const }
}
async function userRow(email: string) {
  const { rows } = await db.query(
    "SELECT id, role, status, must_change_password, password_hash FROM workbench_users WHERE LOWER(email) = LOWER($1)",
    [email],
  )
  return rows[0] as any
}

before(async () => {
  db = new PGlite()
  ;(globalThis as any).__e2eDb = db
  for (const name of ["0001_auth_schema", "0002_password_reset_purpose", "0003_signup_email_verification", "0004_owner_promotion_audit", "0005_decision_audit_outbox", "0006_outbox_stepup_audit", "0007_outbox_event_identity", "0008_event_identity_check", "0009_reset_issuance_order"]) {
    await db.exec(
      readFileSync(new URL(`../../db/migrations/${name}.sql`, import.meta.url), "utf8"),
    )
  }
  auth = await import("../../lib/auth-server.ts")
  await auth.verifyAuthSchema() // real verify-only check against migrated schema
})

after(async () => {
  globalThis.fetch = realFetch
  await db.close()
})

test("seeded owners: initial pair atomically, bootstrap then expires, forced reset", async () => {
  // Production seed contract (#79 successor): the initial equal-owner
  // pair is created in ONE statement from a zero-owner, zero-history
  // state under the governance lock; bootstrap authority then
  // expires, so no second/replacement owner can be seeded later.
  // The script itself is a top-level CLI, so the harness drives its
  // exported helpers and the identical production insert SQL.
  const { emails, error } = parseSeedEmails(
    "existing-owner@example.test,seeded-owner@example.test",
  )
  assert.equal(error, null)
  const { rows: existing } = await db.query(
    "SELECT email FROM workbench_users WHERE LOWER(email) = ANY($1)",
    [emails],
  )
  const decision = decideBootstrapSeed(emails, existing.map((r: any) => r.email))
  assert.equal(decision.action, "create")
  assert.deepEqual(decision.createEmails, emails)
  const temporaryPasswords = emails.map(() => generateTemporaryPassword())
  ;(globalThis as any).__seededOwnerTempPassword = temporaryPasswords[1]
  const batch = await Promise.all(emails.map(async (email: string, i: number) => ({
    id: `USR-${randomUUID()}`,
    name: i === 0 ? "Existing Owner" : "Seeded Owner",
    email,
    hash: await bcrypt.hash(temporaryPasswords[i], 12),
  })))
  const created = await db.transaction(async (tx: any) => {
    await tx.query(OWNER_GOVERNANCE_LOCK_SQL)
    return (await tx.query(buildBootstrapOwnersInsertSql(batch.length),
      batch.flatMap((b: any) => [b.id, b.name, b.email, b.hash]))).rows
  })
  assert.equal(created.length, 2, "initial pair created atomically")
  // Single-email bootstrap refuses (#81 P2); bootstrap expired:
  // a further pair seed mint (second/replacement) also refuses.
  assert.equal(decideBootstrapSeed(["replacement@example.test"], []).reason,
    "pair-required")
  assert.throws(() => buildBootstrapOwnersInsertSql(1),
    /exactly the initial owner pair/)
  const refused = await db.transaction(async (tx: any) => {
    await tx.query(OWNER_GOVERNANCE_LOCK_SQL)
    return (await tx.query(buildBootstrapOwnersInsertSql(2), [
      `USR-${randomUUID()}`, "Replacement", "replacement@example.test", "hash",
      `USR-${randomUUID()}`, "Replacement Two", "replacement2@example.test", "hash",
    ])).rows
  })
  assert.equal(refused.length, 0)
  // Rerun decision is a safe no-op for both accounts.
  const rerun = decideBootstrapSeed(emails, emails)
  assert.equal(rerun.action, "noop")
  assert.deepEqual(rerun.createEmails, [])
  const seeded = await userRow("seeded-owner@example.test")
  assert.equal(seeded.role, "OWNER")
  assert.equal(seeded.status, "Active")
  assert.equal(seeded.must_change_password, true)
  // Fixture shortcut: owner1 has already completed the forced
  // rotation (that journey itself is proven for owner2 below), so
  // later approval/step-up journeys can act as owner1.
  const existingHash = await bcrypt.hash("existing-owner-password-1", 12)
  await db.query(
    "UPDATE workbench_users SET password_hash=$1, must_change_password=FALSE WHERE LOWER(email)=LOWER($2)",
    [existingHash, "existing-owner@example.test"],
  )
  const existingAfter = await userRow("existing-owner@example.test")
  assert.equal(existingAfter.password_hash, existingHash)
  assert.equal(existingAfter.must_change_password, false)
})

test("sign-up: chosen password hashed, Unverified, OTP verify -> Pending, owner notified only then", async () => {
  cookieJar.clear()
  const ownerBefore = emailsTo("existing-owner@example.test").length
  const { challenge } = await auth.signUp("New Employee", "employee@example.test", "employee-password-1")
  let row = await userRow("employee@example.test")
  assert.equal(row.status, "Unverified")
  assert.equal(row.role, "EMPLOYEE")
  assert.notEqual(row.password_hash, "employee-password-1")
  assert.equal(await bcrypt.compare("employee-password-1", row.password_hash), true)
  assert.equal(emailsTo("existing-owner@example.test").length, ownerBefore, "owner not notified before email verification")
  assert.match(lastEmailTo("employee@example.test")!.subject, /verify/i)
  // No login/session/protected access while unverified; not in approval queue.
  await assert.rejects(auth.beginLogin("employee@example.test", "employee-password-1"), /Invalid email or password/)
  assert.equal(await auth.getSession(), null)
  assert.ok(!(await auth.listPendingUsers()).some((u: any) => u.email === "employee@example.test"))
  // Cross-purpose: signup OTP cannot be consumed as login OTP and vice versa.
  const code = otpFromEmail("employee@example.test")
  await assert.rejects(auth.verifyOtpAndLogin(challenge, code), /Invalid or expired code/)
  const wrong = code === "000000" ? "000001" : "000000"
  await assert.rejects(auth.verifySignupOtp(challenge, wrong), /Invalid code/)
  await assert.rejects(auth.resendSignupOtp(challenge), /wait a minute/)
  const verified = await auth.verifySignupOtp(challenge, code)
  assert.equal(verified.status, "Pending")
  row = await userRow("employee@example.test")
  assert.equal(row.status, "Pending")
  assert.equal(cookieJar.has("gg_session"), false, "no session issued at verification")
  assert.equal(await auth.getSession(), null)
  await assert.rejects(auth.verifySignupOtp(challenge, code), /Invalid or expired code/, "OTP single-use")
  const mail = lastEmailTo("existing-owner@example.test")
  assert.match(mail!.subject, /approval request/i)
  approvalMailIsQueueOnly()
  // Pending still cannot log in; duplicate sign-up generic, no second owner email.
  await assert.rejects(auth.beginLogin("employee@example.test", "employee-password-1"), /Invalid email or password/)
  const beforeCount = emailsTo("existing-owner@example.test").length
  const dup = await auth.signUp("New Employee", "employee@example.test", "employee-password-1")
  assert.ok(dup.challenge)
  assert.equal(emailsTo("existing-owner@example.test").length, beforeCount)
  const { rows } = await db.query(
    "SELECT count(*)::int AS n FROM workbench_users WHERE email = 'employee@example.test'",
  )
  assert.equal((rows[0] as any).n, 1)
})

test("owner approval via queue + step-up activates account; bearer links retired", async () => {
  await assert.rejects(auth.decideByToken("legacy-token"), /Approval links are retired/)
  const actor = await existingOwnerActor()
  const target = await userRow("employee@example.test")
  // Wrong step-up password decides nothing.
  await assert.rejects(
    auth.decidePendingUser(actor, target.id, "approve", "wrong-password-1"),
    /Step-up/)
  assert.equal((await userRow("employee@example.test")).status, "Pending")
  const result = await auth.decidePendingUser(
    actor, target.id, "approve", "existing-owner-password-1")
  assert.equal(result.status, "Active")
  assert.equal(result.emailSent, true)
  assert.match(lastEmailTo("employee@example.test")!.subject, /approved/i)
  // Repeat decision fails closed and is audited as a denial.
  await assert.rejects(
    auth.decidePendingUser(actor, target.id, "reject", "existing-owner-password-1"),
    /already decided/)
  const { rows } = await db.query(
    "SELECT action FROM workbench_owner_audit WHERE target_id = $1 ORDER BY created_at, id",
    [target.id])
  assert.deepEqual(rows.map((r: any) => r.action),
    ["signup-approved", "signup-decision-denied"])
  assert.equal((await userRow("employee@example.test")).status, "Active")
})

test("approved user logs in with password + emailed OTP; wrong/replayed codes fail; session issued", async () => {
  cookieJar.clear()
  const { challenge } = await auth.beginLogin("employee@example.test", "employee-password-1")
  const code = otpFromEmail("employee@example.test")
  const wrong = code === "000000" ? "000001" : "000000"
  await assert.rejects(auth.verifyOtpAndLogin(challenge, wrong), /Invalid code/)
  assert.equal(cookieJar.has("gg_session"), false, "no session before OTP succeeds")
  // Resend inside the cooldown is refused and does not mint a new code.
  await assert.rejects(auth.resendOtp(challenge), /wait a minute/)
  const session = await auth.verifyOtpAndLogin(challenge, code)
  assert.ok("user" in session && session.user.email === "employee@example.test")
  assert.equal(cookieJar.has("gg_session"), true)
  const current = await auth.getSession()
  assert.equal(current?.user.role, "EMPLOYEE")
  assert.match(lastEmailTo("employee@example.test")!.subject, /sign-in/i)
  await assert.rejects(auth.verifyOtpAndLogin(challenge, code), /Invalid or expired code/)
})

test("rejection journey: queue reject with step-up rejects, sends rejection email, login stays generic", async () => {
  const rej = await auth.signUp("Rejected Person", "rejected@example.test", "rejected-password-1")
  await auth.verifySignupOtp(rej.challenge, otpFromEmail("rejected@example.test"))
  approvalMailIsQueueOnly()
  const result = await auth.decidePendingUser(
    await existingOwnerActor(), (await userRow("rejected@example.test")).id,
    "reject", "existing-owner-password-1")
  assert.equal(result.status, "Rejected")
  assert.match(lastEmailTo("rejected@example.test")!.text, /not approved/i)
  await assert.rejects(
    auth.beginLogin("rejected@example.test", "rejected-password-1"),
    /Invalid email or password/,
  )
  // Unknown account is indistinguishable.
  await assert.rejects(
    auth.beginLogin("nobody@example.test", "whatever-password-1"),
    /Invalid email or password/,
  )
})

test("seeded owner forced reset: temp password + OTP issues no session until permanent password set", async () => {
  cookieJar.clear()
  const temp = (globalThis as any).__seededOwnerTempPassword as string
  const { challenge } = await auth.beginLogin("seeded-owner@example.test", temp)
  const code = otpFromEmail("seeded-owner@example.test")
  const step = await auth.verifyOtpAndLogin(challenge, code)
  assert.ok("passwordChangeRequired" in step && step.passwordChangeRequired)
  assert.equal(cookieJar.has("gg_session"), false, "no session before forced reset")
  assert.equal(await auth.getSession(), null)
  const resetChallenge = (step as any).resetChallenge as string
  // Reusing the temporary password as the permanent one is refused.
  // Cross-purpose: forced token presented to the forgot flow fails.
  await assert.rejects(
    auth.changePasswordWithResetToken(resetChallenge, "cross-purpose-1", "FORGOT_PASSWORD"),
    /not valid for this flow/,
  )
  await assert.rejects(auth.changePasswordWithResetToken(resetChallenge, temp, "FORCED_FIRST_LOGIN"), /different/)
  const changed = await auth.changePasswordWithResetToken(
    resetChallenge,
    "seeded-owner-permanent-1",
    "FORCED_FIRST_LOGIN",
  )
  assert.equal(changed.passwordChanged, true)
  await assert.rejects(
    auth.changePasswordWithResetToken(resetChallenge, "another-permanent-1", "FORCED_FIRST_LOGIN"),
    /expired|already used|not required/i,
  )
  assert.equal((await userRow("seeded-owner@example.test")).must_change_password, false)
  // Temporary password is dead; permanent password + OTP logs in as OWNER.
  await assert.rejects(auth.beginLogin("seeded-owner@example.test", temp), /Invalid email/)
  const login = await auth.beginLogin("seeded-owner@example.test", "seeded-owner-permanent-1")
  const session = await auth.verifyOtpAndLogin(
    login.challenge,
    otpFromEmail("seeded-owner@example.test"),
  )
  assert.ok("user" in session && session.user.role === "OWNER")
  assert.equal((await auth.getSession())?.user.email, "seeded-owner@example.test")
})

test("expired OTP is rejected", async () => {
  const { challenge } = await auth.beginLogin("employee@example.test", "employee-password-1")
  const code = otpFromEmail("employee@example.test")
  // Simulate the 10-minute TTL elapsing (test-only clock manipulation).
  await db.query(
    "UPDATE workbench_login_otps SET expires_at = NOW() - interval '1 minute' WHERE consumed_at IS NULL",
  )
  await assert.rejects(auth.verifyOtpAndLogin(challenge, code), /Invalid or expired code/)
})

test("email transport failure fails closed: no usable OTP challenge", async () => {
  emailTransportFails = true
  try {
    await assert.rejects(
      auth.beginLogin("employee@example.test", "employee-password-1"),
      /Could not send the verification email/,
    )
  } finally {
    emailTransportFails = false
  }
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM workbench_login_otps o
     JOIN workbench_users u ON u.id = o.user_id
     WHERE u.email = 'employee@example.test' AND o.consumed_at IS NULL`,
  )
  assert.equal((rows[0] as any).n, 0, "failed-send challenge must be consumed")
})

test("forgot password: purpose persisted, cross-purpose and state-change rejected, single-use", async () => {
  await auth.requestPasswordReset("employee@example.test")
  const mail = lastEmailTo("employee@example.test")
  const token = mail!.text.match(/reset-password#token=(\S+)/)?.[1]
  assert.ok(token, "reset email must carry fragment token")
  const { rows } = await db.query(
    `SELECT r.purpose FROM workbench_password_resets r
     JOIN workbench_users u ON u.id = r.user_id
     WHERE u.email = 'employee@example.test' AND r.used_at IS NULL`,
  )
  assert.deepEqual(rows.map((r: any) => r.purpose), ["FORGOT_PASSWORD"])
  // Cross-purpose: emailed token cannot satisfy forced first-login.
  await assert.rejects(
    auth.changePasswordWithResetToken(token, "cross-purpose-2", "FORCED_FIRST_LOGIN"),
    /not valid for this flow/,
  )
  // State change after issuance: account enters forced change, so the
  // forgot token must no longer be consumable even in its own flow.
  await db.query(
    "UPDATE workbench_users SET must_change_password = TRUE WHERE email = 'employee@example.test'",
  )
  await assert.rejects(
    auth.changePasswordWithResetToken(token, "state-change-1", "FORGOT_PASSWORD"),
    /not available/,
  )
  await db.query(
    "UPDATE workbench_users SET must_change_password = FALSE WHERE email = 'employee@example.test'",
  )
  // Correct purpose + eligible state succeeds exactly once; sessions die.
  const changed = await auth.changePasswordWithResetToken(token, "employee-password-2", "FORGOT_PASSWORD")
  assert.equal(changed.passwordChanged, true)
  await assert.rejects(
    auth.changePasswordWithResetToken(token, "employee-password-3", "FORGOT_PASSWORD"),
    /already used|not required/,
  )
  await assert.rejects(auth.beginLogin("employee@example.test", "employee-password-1"), /Invalid email/)
})

test("unverified matrix: expired OTP, attempts cap, duplicate re-issue, forgot ineligible, owner queue denial", async () => {
  const a = await auth.signUp("Unverified A", "unverified-a@example.test", "unverified-password-1")
  const codeA = otpFromEmail("unverified-a@example.test")
  await db.query("UPDATE workbench_login_otps SET expires_at = NOW() - interval '1 minute' WHERE purpose = 'SIGNUP_VERIFY' AND consumed_at IS NULL")
  await assert.rejects(auth.verifySignupOtp(a.challenge, codeA), /Invalid or expired code/)
  assert.equal((await userRow("unverified-a@example.test")).status, "Unverified")
  // Duplicate signup while Unverified re-issues a fresh OTP to the mailbox.
  const b = await auth.signUp("Unverified A", "unverified-a@example.test", "unverified-password-1")
  const codeB = otpFromEmail("unverified-a@example.test")
  const wrong = codeB === "000000" ? "000001" : "000000"
  for (let i = 0; i < 5; i++) await assert.rejects(auth.verifySignupOtp(b.challenge, wrong), /Invalid code|Invalid or expired/)
  await assert.rejects(auth.verifySignupOtp(b.challenge, codeB), /Invalid or expired code/, "attempts cap blocks even correct code")
  // Forgot-password never emails Unverified/Pending/Rejected accounts.
  const before = sentEmails.length
  await auth.requestPasswordReset("unverified-a@example.test")
  await auth.requestPasswordReset("rejected@example.test")
  assert.equal(sentEmails.length, before)
  // Unauthorized owner actions: no session and EMPLOYEE session both denied.
  cookieJar.clear()
  await assert.rejects(auth.requireRole(["OWNER"]), /Authentication required/)
  const login = await auth.beginLogin("employee@example.test", "employee-password-2")
  await auth.verifyOtpAndLogin(login.challenge, otpFromEmail("employee@example.test"))
  await assert.rejects(auth.requireRole(["OWNER"]), /not authorized/)
  assert.equal((await auth.getSession())?.user.role, "EMPLOYEE")
})

test("DB rate limit primitive trips at limit", async () => {
  const key = `e2e-rate-${randomUUID()}`
  assert.equal(await auth.dbRateLimited(key, 2, 3600), false)
  assert.equal(await auth.dbRateLimited(key, 2, 3600), false)
  assert.equal(await auth.dbRateLimited(key, 2, 3600), true)
})
