import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  NOTIFICATION_OUTBOX_CLAIM_SQL, NOTIFICATION_OUTBOX_FINALIZE_SQL,
  NOTIFICATION_OUTBOX_INSERT_SQL, NOTIFICATION_OUTBOX_MARK_SQL,
  STEP_UP_AUDIT_SQL, STEP_UP_MAX_ATTEMPTS, stepUpAttemptDisposition,
  dedupeRecipients, isNotificationOutboxKind,
  sanitizeAuditDetail, validId,
} from "../lib/auth-flow.ts"
import { sendEmail } from "../lib/email-core.ts"

/**
 * gritgrid-workbench #82 successor: outbox claim fencing / dead-letter
 * and step-up failure audit (Astra 6585756687 carried Y1/N3/N4,
 * R491-1/2, R496-2/3; GPT 8289710697 overall blockers).
 * Exact production SQL vs PGlite (single-connection limitation:
 * true two-connection concurrency NOT proven).
 */
const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")

async function outboxDb() {
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  for (const m of ["0001_auth_schema", "0002_password_reset_purpose",
    "0003_signup_email_verification", "0004_owner_promotion_audit",
    "0005_decision_audit_outbox", "0006_outbox_stepup_audit"])
    await db.exec(read(`db/migrations/${m}.sql`))
  const seedUser = (uid: string) => db.query(
    "INSERT INTO workbench_users (id,name,email,password_hash,role,status,must_change_password) VALUES ($1,$2,$3,'x','OWNER','Active',FALSE)",
    [uid, uid, `${uid.toLowerCase()}@example.test`])
  const seedRow = (rid: string, kind: string, status: string, attempts: number,
    ageMin: number, nextInMin = -1) => db.query(
    `INSERT INTO workbench_notification_outbox
     (id,kind,recipient,subject,body,status,attempts,created_at,updated_at,next_attempt_at)
     VALUES ($1,$2,'o@example.test','s','b',$3,$4,
             NOW()-make_interval(mins=>$5),NOW()-make_interval(mins=>$5),
             NOW()+make_interval(mins=>$6))`,
    [rid, kind, status, attempts, ageMin, nextInMin])
  const row = async (rid: string) => (await db.query(
    "SELECT status,attempts,claim_token,last_reason,next_attempt_at>NOW() AS backed_off FROM workbench_notification_outbox WHERE id=$1",
    [rid])).rows[0] as any
  return { db, seedUser, seedRow, row }
}

test("validId: CRLF/ANSI/space/slash ids refused, generated ids accepted", () => {
  for (const bad of ["USR-x\r\nForged: yes", "USR-x\u001b[31m", " USR-x", "USR-x ",
    "USR/x", "USR x", "", "x".repeat(129), 42, null, undefined])
    assert.equal(validId(bad), false, JSON.stringify(bad))
  for (const good of ["USR-owner1", "USR-123e4567-e89b-12d3-a456-426614174000",
    "123e4567-e89b-12d3-a456-426614174000", "REQ-1"])
    assert.equal(validId(good), true, good)
  assert.equal(sanitizeAuditDetail("a\r\nb\u001b[31mc"), "a b c")
  assert.deepEqual(
    dedupeRecipients(["Owner@Example.test", "owner@example.test", "bad\r\n@x", "two@example.test"]),
    ["Owner@Example.test", "two@example.test"])
  assert.equal(isNotificationOutboxKind("owner-change"), true)
  assert.equal(isNotificationOutboxKind("otp"), false)
})

test("outbox claim: fenced lease, no attempt burn, owner-change priority", async () => {
  const { db, seedRow, row } = await outboxDb()
  try {
    await seedRow("OB-approval-old", "approval-request", "failed", 1, 60)
    await seedRow("OB-owner-newer", "owner-change", "pending", 0, 30)
    await seedRow("OB-backoff", "owner-change", "failed", 1, 60, 30)
    await seedRow("OB-capped", "owner-change", "failed", 5, 60)
    await seedRow("OB-sent", "owner-change", "sent", 1, 60)
    const claimed = await db.query(NOTIFICATION_OUTBOX_CLAIM_SQL, [1, "claim-a"])
    assert.deepEqual(claimed.rows.map((r: any) => r.id), ["OB-owner-newer"],
      "owner-change mail is not starved behind older signup mail")
    assert.equal((claimed.rows[0] as any).attempts, 0, "claim must not burn an attempt")
    assert.equal((claimed.rows[0] as any).claim_token, "claim-a")
    // A second worker cannot claim the leased row; it gets the next row.
    const second = await db.query(NOTIFICATION_OUTBOX_CLAIM_SQL, [10, "claim-b"])
    assert.deepEqual(second.rows.map((r: any) => r.id), ["OB-approval-old"])
    // Finalize is fenced by claim token: wrong token changes nothing.
    assert.equal((await db.query(NOTIFICATION_OUTBOX_FINALIZE_SQL,
      ["OB-owner-newer", "claim-b", "sent", null])).rows.length, 0)
    assert.equal((await row("OB-owner-newer")).status, "pending")
    const done = await db.query(NOTIFICATION_OUTBOX_FINALIZE_SQL,
      ["OB-owner-newer", "claim-a", "failed", "provider-500"])
    assert.equal(done.rows.length, 1)
    const after = await row("OB-owner-newer")
    assert.deepEqual([after.status, after.attempts, after.claim_token, after.backed_off],
      ["failed", 1, null, true], "one real attempt counted, backoff scheduled, lease cleared")
  } finally { await db.close() }
})

test("outbox dead-letter: cap and unknown kind are terminal, mark is fenced", async () => {
  const { db, seedRow, row } = await outboxDb()
  try {
    await seedRow("OB-last", "owner-change", "failed", 4, 60)
    await db.query(NOTIFICATION_OUTBOX_CLAIM_SQL, [10, "claim-a"])
    await db.query(NOTIFICATION_OUTBOX_FINALIZE_SQL,
      ["OB-last", "claim-a", "failed", "provider-500"])
    assert.deepEqual([(await row("OB-last")).status, (await row("OB-last")).attempts],
      ["dead", 5])
    assert.equal((await db.query(NOTIFICATION_OUTBOX_CLAIM_SQL, [10, "claim-b"])).rows.length, 0,
      "dead rows are never reclaimed")
    // Initial-send mark only from pending/unclaimed; a late duplicate
    // mark cannot resurrect or recount a finalized row.
    await db.query(NOTIFICATION_OUTBOX_INSERT_SQL,
      ["OB-init", "owner-change", "o@example.test", "s", "b"])
    assert.equal((await db.query(NOTIFICATION_OUTBOX_MARK_SQL,
      ["OB-init", "failed", "provider-500"])).rows.length, 1)
    assert.equal((await db.query(NOTIFICATION_OUTBOX_MARK_SQL,
      ["OB-init", "sent", null])).rows.length, 0)
    assert.deepEqual([(await row("OB-init")).status, (await row("OB-init")).attempts],
      ["failed", 1])
  } finally { await db.close() }
})

test("step-up failure audit is durable, detailed and append-only", async () => {
  const { db, seedUser } = await outboxDb()
  try {
    await seedUser("USR-owner1")
    await seedUser("USR-owner2")
    for (const actor of ["USR-owner1", "USR-owner2"]) {
      const rows = await db.query(STEP_UP_AUDIT_SQL,
        [`AUD-${actor}`, actor, "step-up-failed", "request-reject:REQ-1"])
      assert.equal(rows.rows.length, 1, actor)
    }
    const audit = await db.query(
      "SELECT actor_id,target_id,action,detail FROM workbench_owner_audit ORDER BY actor_id")
    assert.deepEqual(audit.rows.map((r: any) => [r.actor_id, r.target_id, r.action, r.detail]), [
      ["USR-owner1", "USR-owner1", "step-up-failed", "request-reject:REQ-1"],
      ["USR-owner2", "USR-owner2", "step-up-failed", "request-reject:REQ-1"],
    ], "identical audit either direction")
    await assert.rejects(db.query(
      "UPDATE workbench_owner_audit SET detail='x' WHERE actor_id='USR-owner1'"))
  } finally { await db.close() }
})

test("step-up boundary: 19/20 evaluated as failed, 21+ blocked rate-limited, both owners", async () => {
  // Pure disposition at the exact boundary (#83 P2 off-by-one).
  assert.deepEqual(stepUpAttemptDisposition(STEP_UP_MAX_ATTEMPTS - 1),
    { blocked: false, auditAction: "step-up-failed", notifyThreshold: false })
  assert.deepEqual(stepUpAttemptDisposition(STEP_UP_MAX_ATTEMPTS),
    { blocked: false, auditAction: "step-up-failed", notifyThreshold: true },
    "20th attempt was evaluated: failed, not rate-limited; notify once")
  for (const count of [STEP_UP_MAX_ATTEMPTS + 1, STEP_UP_MAX_ATTEMPTS + 5])
    assert.deepEqual(stepUpAttemptDisposition(count),
      { blocked: true, auditAction: "step-up-rate-limited", notifyThreshold: false },
      "blocked attempts audit rate-limited, no repeat notification")
  // Fixed-window rollover restarts count at 1: evaluated, no notify;
  // reaching the cap again in the new window notifies once more.
  assert.deepEqual(stepUpAttemptDisposition(1),
    { blocked: false, auditAction: "step-up-failed", notifyThreshold: false })
  // Durable audit rows identical for both owners at each boundary.
  const { db, seedUser } = await outboxDb()
  try {
    await seedUser("USR-owner1")
    await seedUser("USR-owner2")
    for (const actor of ["USR-owner1", "USR-owner2"])
      for (const count of [19, 20, 21, 22]) {
        const d = stepUpAttemptDisposition(count)
        const rows = await db.query(STEP_UP_AUDIT_SQL,
          [`AUD-${actor}-${count}`, actor, d.auditAction, `ctx:${count}`])
        assert.equal(rows.rows.length, 1, `${actor} count=${count}`)
      }
    const audit = await db.query(
      "SELECT actor_id,action,detail FROM workbench_owner_audit ORDER BY actor_id,detail")
    assert.deepEqual(audit.rows.map((r: any) => [r.actor_id, r.action, r.detail]), [
      ["USR-owner1", "step-up-failed", "ctx:19"],
      ["USR-owner1", "step-up-failed", "ctx:20"],
      ["USR-owner1", "step-up-rate-limited", "ctx:21"],
      ["USR-owner1", "step-up-rate-limited", "ctx:22"],
      ["USR-owner2", "step-up-failed", "ctx:19"],
      ["USR-owner2", "step-up-failed", "ctx:20"],
      ["USR-owner2", "step-up-rate-limited", "ctx:21"],
      ["USR-owner2", "step-up-rate-limited", "ctx:22"],
    ])
  } finally { await db.close() }
  // Source pin: blocked path audits durably, threshold via disposition.
  const server = read("lib/auth-server.ts")
  assert.match(server, /stepUpAttemptDisposition\(reservation\.count\)/)
  assert.match(server, /disposition\.notifyThreshold/)
  assert.doesNotMatch(server, /reservation\.count >= STEP_UP_MAX_ATTEMPTS/)
})

test("email send: bounded timeout and stable idempotency key across retry", async () => {
  process.env.RESEND_API_KEY = "re_test_fake_key_not_real"
  process.env.WORKBENCH_EMAIL_FROM = "GritGrid Workbench <no-reply@example.test>"
  const calls: any[] = []
  let attempt = 0
  const fetchFn = async (_url: string, init: any) => {
    calls.push(init)
    attempt += 1
    if (attempt === 1) {
      await new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const e = new Error("aborted"); e.name = "AbortError"; reject(e)
        })
      })
    }
    return { ok: true, status: 200 } as Response
  }
  const result = await sendEmail("owner-change", "o@example.test", "s", "b", {
    fetchFn: fetchFn as any, sleep: async () => {}, timeoutMs: 5,
    idempotencyKey: "OB-123",
  })
  assert.equal(result.sent, true)
  assert.equal(calls.length, 2)
  assert.ok(calls.every((c) => c.headers["Idempotency-Key"] === "OB-123"))
  assert.ok(calls.every((c) => c.signal instanceof AbortSignal))
})

test("source pins: failure-only step-up, no retry on governance read, actor named", () => {
  const server = read("lib/auth-server.ts")
  assert.match(server, /dbRateLimitReserve/)
  assert.match(server, /dbRateLimitRelease/)
  assert.match(server, /STEP_UP_AUDIT_SQL/)
  assert.match(server, /Acting owner:/)
  assert.match(server, /Promise\.all\(recipients\.map/)
  const readFn = server.slice(server.indexOf("export async function listOwnerGovernance"))
  assert.doesNotMatch(readFn.slice(0, readFn.indexOf("export async function getSession")),
    /retryNotificationOutbox/, "governance read must not await outbox retry")
  // Seed count refusal precedes any DB connection (GPT 8289710697).
  const seed = read("scripts/seed-owners.mjs")
  assert.ok(seed.indexOf("emails.length !== OWNER_CAP") < seed.indexOf("neon(databaseUrl)"))
})
