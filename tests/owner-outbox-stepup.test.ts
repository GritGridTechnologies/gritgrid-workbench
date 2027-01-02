import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  NOTIFICATION_OUTBOX_CLAIM_SQL, NOTIFICATION_OUTBOX_FINALIZE_SQL,
  NOTIFICATION_OUTBOX_INSERT_SQL, NOTIFICATION_OUTBOX_MARK_SQL,
  STEP_UP_AUDIT_SQL, STEP_UP_MAX_ATTEMPTS, STEP_UP_WINDOW_SECONDS,
  STEP_UP_FAULT_MAX_ATTEMPTS, RATE_LIMIT_STATE_SQL,
  RATE_LIMIT_RESERVE_SQL, RATE_LIMIT_RELEASE_SQL, STEP_UP_PASSWORD_HASH_SQL,
  RATE_LIMIT_RESERVE_ATTEMPT_SQL, RATE_LIMIT_ATTEMPT_STATE_SQL,
  RATE_LIMIT_ATTEMPT_EVIDENCE_SQL, parseRateLimitReserveAttemptRow,
  parseAttemptEvidenceRow, isCanonicalEventId,
  RATE_LIMIT_CLEANUP_SQL, canonicalWindowStart, stepUpFaultBudgetKey,
  OWNER_OBLIGATION_RECIPIENT, NOTIFICATION_OWNER_OBLIGATION_INSERT_SQL,
  NOTIFICATION_OWNER_OBLIGATION_REQUEUE_SQL, NOTIFICATION_OWNER_COVERED_SQL,
  NOTIFICATION_OWNER_INFLIGHT_SQL, NOTIFICATION_OWNER_OBLIGATION_ASSIGN_EVENT_SQL,
  NOTIFICATION_OWNER_OBLIGATION_RELEASE_SQL,
  recoverOwnerObligationFlow,
  stepUpAttemptDisposition, verifyStepUpFlow, notifyOwnersAndTargetFlow,
  parseRateLimitReserveRow, parseRateLimitStateRow, verifyRateLimitRelease,
  notifyDeliveryIncomplete,
  dedupeRecipients, classifyRecipients, isNotificationOutboxKind,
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
    "0005_decision_audit_outbox", "0006_outbox_stepup_audit", "0007_outbox_event_identity", "0008_event_identity_check", "0009_reset_issuance_order"])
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
      ["OB-init", "owner-change", "o@example.test", "s", "b", null])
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
  assert.match(server, /verifyStepUpFlow\(actor, stepUpPassword, rawContext/)
  assert.match(read("lib/auth-flow.ts"), /stepUpAttemptDisposition\(reservation\.count\)/)
  assert.match(read("lib/auth-flow.ts"), /disposition\.notifyThreshold/)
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
  assert.match(read("lib/auth-flow.ts"), /Promise\.all\(recipients\.map/)
  const readFn = server.slice(server.indexOf("export async function listOwnerGovernance"))
  assert.doesNotMatch(readFn.slice(0, readFn.indexOf("export async function getSession")),
    /retryNotificationOutbox/, "governance read must not await outbox retry")
  // Seed count refusal precedes any DB connection (GPT 8289710697).
  const seed = read("scripts/seed-owners.mjs")
  assert.ok(seed.indexOf("emails.length !== OWNER_CAP") < seed.indexOf("neon(databaseUrl)"))
})

/**
 * #84 P2 integration: exercise the ACTUAL verifyStepUpFlow (the same
 * function auth-server wires to Neon/bcrypt/outbox) against PGlite
 * using the exact production reserve/release/lookup/audit SQL.
 * Password comparison and threshold notification are counting stubs;
 * everything else (counts, window, audit rows) is persisted state.
 * PGlite is single-connection: concurrent calls serialise at the DB,
 * so true two-connection concurrency remains NOT proven.
 */
async function stepUpHarness() {
  const { db, seedUser } = await outboxDb()
  const { createHash, randomUUID } = await import("node:crypto")
  await seedUser("USR-owner1")
  await seedUser("USR-owner2")
  await db.query("UPDATE workbench_users SET password_hash='hash-'||id")
  const compares = new Map<string, number>()
  const notifications: Array<[string, string]> = []
  const operational: Array<[string, string]> = []
  const keyHash = (actorId: string) =>
    createHash("sha256").update(`ratelimit:stepup:${actorId}`).digest("hex")
  const deps = {
    reserve: async (actorId: string, attemptId: string) => {
      const r = await db.query(RATE_LIMIT_RESERVE_ATTEMPT_SQL,
        [keyHash(actorId), STEP_UP_WINDOW_SECONDS,
         createHash("sha256").update(`ratelimit-attempt:${actorId}:${attemptId}`).digest("hex")])
      return parseRateLimitReserveAttemptRow(r.rows[0] as any)
    },
    release: async (actorId: string, windowStart: string | null) => {
      if (!windowStart) return false
      const r = await db.query(RATE_LIMIT_RELEASE_SQL, [keyHash(actorId), windowStart])
      if (r.rows.length === 1)
        return verifyRateLimitRelease(r.rows as any, windowStart, null)
      const st = await db.query(RATE_LIMIT_STATE_SQL,
        [keyHash(actorId), STEP_UP_WINDOW_SECONDS])
      const row = st.rows[0] as any
      return verifyRateLimitRelease(r.rows as any, windowStart,
        row ? parseRateLimitStateRow(row) : null)
    },
    passwordHash: async (actorId: string) => {
      const r = await db.query(STEP_UP_PASSWORD_HASH_SQL, [actorId])
      return (r.rows[0] as any)?.password_hash ?? null
    },
    comparePassword: async (password: string, hash: string) => {
      compares.set(hash, (compares.get(hash) ?? 0) + 1)
      return password === "correct-password" && hash.startsWith("hash-USR-")
    },
    audit: async (actorId: string, action: string, context: string) => {
      await db.query(STEP_UP_AUDIT_SQL, [randomUUID(), actorId, action, context])
    },
    notifyThreshold: async (actorId: string, context: string) => {
      notifications.push([actorId, context])
      return { recipients: 2, sent: 2 }
    },
    reserveFault: async (actorId: string, mainWindowStart: string | null) => {
      const r = await db.query(RATE_LIMIT_RESERVE_SQL,
        [createHash("sha256").update(
          `ratelimit:${stepUpFaultBudgetKey(actorId, mainWindowStart)}`).digest("hex"),
         STEP_UP_WINDOW_SECONDS])
      const row = r.rows[0] as any
      return { count: row.count, windowStart: mainWindowStart }
    },
    attemptEvidence: async (actorId: string, attemptId: string) => {
      const r = await db.query(RATE_LIMIT_ATTEMPT_EVIDENCE_SQL,
        [createHash("sha256").update(`ratelimit-attempt:${actorId}:${attemptId}`).digest("hex"),
         keyHash(actorId), STEP_UP_WINDOW_SECONDS])
      const row = r.rows[0] as any
      return row ? parseAttemptEvidenceRow(row) : null
    },
    dummyHash: "dummy",
    logOperational: (event: string, actorId: string) => { operational.push([event, actorId]) },
  }
  const actor = (id: string) => ({ id, role: "OWNER", status: "Active" })
  const attempt = (id: string, password: string, ctx = "request-reject:REQ-1") =>
    verifyStepUpFlow(actor(id), password, ctx, deps)
  const storedCount = async (id: string) => {
    const r = await db.query(
      "SELECT count FROM workbench_rate_limits WHERE key_hash=$1", [keyHash(id)])
    return (r.rows[0] as any)?.count ?? 0
  }
  const auditRows = async (id: string) => {
    const r = await db.query(
      `SELECT action,detail FROM workbench_owner_audit
       WHERE actor_id=$1 ORDER BY created_at, detail`, [id])
    return r.rows as Array<{ action: string; detail: string }>
  }
  return { db, attempt, storedCount, auditRows, compares, notifications, operational, keyHash, deps, actor }
}

test("step-up integration: 19/20/21+ end-to-end both owners, notify once, blocked never compared", async () => {
  const h = await stepUpHarness()
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      for (let i = 1; i <= 22; i++) {
        const ctx = i === 20 ? "promote-execute:REQ-9\r\nForged: yes" : `ctx:${i}`
        const r = await h.attempt(id, "wrong-password", ctx)
        assert.deepEqual(r, { ok: false, reason: "required" }, `${id} attempt ${i}`)
        if (i === 19) {
          assert.equal(await h.storedCount(id), 19)
          assert.equal(h.notifications.filter(([a]) => a === id).length, 0)
        }
        if (i === 20) {
          assert.equal(await h.storedCount(id), 20, "20th evaluated failure persists")
          assert.equal(h.notifications.filter(([a]) => a === id).length, 1,
            "threshold notification exactly once at 20")
        }
        if (i > 20) {
          assert.equal(await h.storedCount(id), 20, "blocked attempts release, count not inflated")
          assert.equal(h.notifications.filter(([a]) => a === id).length, 1, "no repeat notify")
        }
      }
      assert.equal(h.compares.get(`hash-${id}`), 20,
        "password compared only for evaluated attempts 1..20, never 21+")
      const rows = await h.auditRows(id)
      assert.equal(rows.length, 22, "every attempt durably audited")
      // WB113: assert per attempt number, never by row position.
      // auditRows orders by (created_at, detail); when timestamps
      // tie, detail sorts lexicographically (ctx:21 before ctx:3),
      // so a positional slice can pull a rate-limited row into the
      // first 20 — the exact #112 PR-CI failure (432/433), while
      // the push run passed. Behaviour was correct; ordering was
      // not chronological. Attempt 20 is the promote-execute ctx.
      const actionByAttempt = new Map<number, string>()
      for (const r of rows) {
        const m = r.detail.match(/ctx:(\d+)/)
        const n = m ? Number(m[1])
          : r.detail.includes("promote-execute:REQ-9") ? 20 : NaN
        assert.ok(Number.isInteger(n), `audit detail names its attempt: ${r.detail}`)
        assert.ok(!actionByAttempt.has(n), `attempt ${n} audited exactly once`)
        actionByAttempt.set(n, r.action)
      }
      for (let n = 1; n <= 20; n++)
        assert.equal(actionByAttempt.get(n), "step-up-failed",
          `attempt ${n} evaluated and failed, not rate-limited`)
      for (const n of [21, 22])
        assert.equal(actionByAttempt.get(n), "step-up-rate-limited",
          `attempt ${n} blocked and audited rate-limited`)
      assert.ok(rows.every((r) => !/[\r\n]/.test(r.detail)), "context sanitised in audit")
      assert.ok(rows.some((r) => r.detail.includes("promote-execute:REQ-9")),
        "sanitised action context persisted")
    }
  } finally { await h.db.close() }
})

test("step-up integration: success releases reservation; concurrent guesses capped at 20 evaluated", async () => {
  const h = await stepUpHarness()
  try {
    // Successes never count: repeated correct step-ups leave count 0.
    for (let i = 0; i < 5; i++)
      assert.deepEqual(await h.attempt("USR-owner1", "correct-password"), { ok: true })
    assert.equal(await h.storedCount("USR-owner1"), 0, "successful reservation released")
    assert.equal((await h.auditRows("USR-owner1")).length, 0, "success writes no failure audit")
    // 25 concurrent wrong guesses: exactly 20 evaluated, 5 blocked.
    const results = await Promise.all(
      Array.from({ length: 25 }, () => h.attempt("USR-owner2", "wrong-password")))
    assert.ok(results.every((r) => !r.ok))
    assert.equal(h.compares.get("hash-USR-owner2"), 20,
      "concurrent reservations do not let evaluated failures exceed cap")
    assert.equal(await h.storedCount("USR-owner2"), 20)
    assert.equal(h.notifications.filter(([a]) => a === "USR-owner2").length, 1)
    const rows = await h.auditRows("USR-owner2")
    assert.equal(rows.filter((r) => r.action === "step-up-failed").length, 20)
    assert.equal(rows.filter((r) => r.action === "step-up-rate-limited").length, 5)
  } finally { await h.db.close() }
})

test("step-up integration: real fixed-window rollover resets count and re-arms one notification", async () => {
  const h = await stepUpHarness()
  try {
    for (let i = 0; i < 21; i++) await h.attempt("USR-owner1", "wrong-password")
    assert.equal(await h.storedCount("USR-owner1"), 20)
    assert.equal(h.notifications.length, 1)
    // Expire the stored window; the next reserve must roll over in SQL.
    await h.db.query(
      "UPDATE workbench_rate_limits SET window_start = NOW() - make_interval(secs => $2) WHERE key_hash=$1",
      [h.keyHash("USR-owner1"), STEP_UP_WINDOW_SECONDS + 1])
    const comparesBefore = h.compares.get("hash-USR-owner1") ?? 0
    await h.attempt("USR-owner1", "wrong-password")
    assert.equal(await h.storedCount("USR-owner1"), 1, "rollover restarts stored count at 1")
    assert.equal((h.compares.get("hash-USR-owner1") ?? 0) - comparesBefore, 1,
      "first attempt in new window is evaluated again")
    assert.equal(h.notifications.length, 1, "no notification at count 1 of new window")
    for (let i = 0; i < 19; i++) await h.attempt("USR-owner1", "wrong-password")
    assert.equal(await h.storedCount("USR-owner1"), 20)
    assert.equal(h.notifications.length, 2, "exactly one new threshold notification in new window")
    await h.attempt("USR-owner1", "wrong-password")
    assert.equal(h.notifications.length, 2, "blocked in new window does not re-notify")
  } finally { await h.db.close() }
})


test("step-up fault injection: reserve/hash/compare/audit/notify/log faults at counts 1 and 20, both owners", async () => {
  const h = await stepUpHarness()
  const faults = ["reserve", "passwordHash", "comparePassword", "audit", "notifyThreshold", "logFailure"] as const
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      for (const preset of [0, 19]) {
        for (const fault of faults) {
          await h.db.query("DELETE FROM workbench_rate_limits")
          h.notifications.length = 0; h.operational.length = 0
          for (let i = 0; i < preset; i++) await h.attempt(id, "wrong-password")
          h.notifications.length = 0; h.operational.length = 0
          const boom = async () => { throw new Error(`fault-${fault}`) }
          const deps: any = { ...h.deps }
          if (fault === "logFailure") deps.logFailure = () => { throw new Error("log boom") }
          else deps[fault] = boom
          const ctx = `ctx:fault-${id}-${preset}-${fault}`
          const r = await verifyStepUpFlow(h.actor(id), "wrong-password", ctx, deps)
          assert.deepEqual(r, { ok: false, reason: "required" }, `${id} preset=${preset} ${fault}`)
          const stored = await h.storedCount(id)
          const rows = (await h.auditRows(id)).filter((x) => x.detail.startsWith(ctx))
          const notified = h.notifications.filter(([a]) => a === id).length
          const ops = h.operational.filter(([, a]) => a === id).map(([e]) => e)
          if (fault === "reserve") {
            assert.equal(stored, preset, "reserve fault takes no slot")
            assert.deepEqual(rows.map((x) => x.detail), [`${ctx} fault:reserve-ambiguous`])
            // R551F-2: no-commit reserve leaves no attempt marker,
            // so pre=19/post=19 is NOT a threshold crossing.
            assert.equal(notified, 0)
            assert.ok(ops.includes("workbench-stepup-reserve-failed"))
          } else if (fault === "passwordHash" || fault === "comparePassword") {
            assert.equal(stored, preset, `${fault} fault releases reservation, cap not burned`)
            assert.deepEqual(rows.map((x) => x.detail),
              [`${ctx} fault:${fault === "passwordHash" ? "password-hash" : "compare"}`])
            assert.equal(notified, 0, "released fault never holds cap, no threshold notify")
            assert.ok(ops.includes("workbench-stepup-fault"))
          } else if (fault === "audit") {
            assert.equal(stored, preset + 1); assert.equal(rows.length, 0)
            assert.equal(notified, preset === 19 ? 1 : 0, "audit fault cannot suppress notify")
            assert.ok(ops.includes("workbench-stepup-audit-failed"))
          } else if (fault === "notifyThreshold") {
            assert.equal(stored, preset + 1); assert.equal(rows.length, 1, "audit persists despite notify fault")
            if (preset === 19) assert.ok(ops.includes("workbench-stepup-notify-failed"))
          } else {
            assert.equal(stored, preset + 1); assert.equal(rows.length, 1,
              "throwing logger cannot suppress durable audit")
            assert.equal(notified, preset === 19 ? 1 : 0,
              "throwing logger cannot suppress threshold notification")
          }
        }
      }
      // Success-path release failure: still succeeds, operational signal restored.
      await h.db.query("DELETE FROM workbench_rate_limits")
      h.operational.length = 0
      const deps: any = { ...h.deps, release: async () => { throw new Error("release boom") } }
      assert.deepEqual(await verifyStepUpFlow(h.actor(id), "correct-password", "ctx:ok", deps), { ok: true })
      assert.ok(h.operational.some(([e, a]) => e === "workbench-stepup-release-failed" && a === id),
        `${id} release failure signalled`)
    }
  } finally { await h.db.close() }
})

test("step-up early returns reserve nothing; null hash uses dummy and fails, both owners", async () => {
  const h = await stepUpHarness()
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      assert.deepEqual(await verifyStepUpFlow({ id, role: "MANAGER", status: "Active" },
        "correct-password", "ctx:x", h.deps), { ok: false, reason: "unauthorized" })
      assert.deepEqual(await h.attempt(id, "x".repeat(73)), { ok: false, reason: "required" },
        ">72-byte password refused before reserve")
      assert.equal(await h.storedCount(id), 0, "unauthorized/unacceptable reserve nothing")
      // Null hash (forced rotation): dummy-hash compare, correct password still fails.
      await h.db.query("UPDATE workbench_users SET must_change_password=TRUE WHERE id=$1", [id])
      assert.deepEqual(await h.attempt(id, "correct-password"), { ok: false, reason: "required" })
      assert.equal(h.compares.get("dummy"), id === "USR-owner1" ? 1 : 2, "dummy hash compared")
      assert.equal(await h.storedCount(id), 1)
      await h.db.query("UPDATE workbench_users SET must_change_password=FALSE WHERE id=$1", [id])
    }
    const server = read("lib/auth-server.ts")
    const fn = server.slice(server.indexOf("async function verifyStepUp"))
    assert.ok(fn.indexOf("stepUpPasswordAcceptable") < fn.indexOf("database()"),
      "actor/password validated before DB construction")
    assert.match(server, /workbench-stepup-release-failed|logOperational/)
  } finally { await h.db.close() }
})

/**
 * R546 (#86 successor): production notification delivery counts,
 * combined release/threshold faults, ambiguous reserve outcomes and
 * the separate infrastructure-fault budget. Both owners, direction
 * swapped; PGlite single-connection limitation unchanged.
 */
test("R546-1 notify flow: owner-query and per-recipient failures counted, both owners", async () => {
  for (const id of ["USR-owner1", "USR-owner2"]) {
    const other = id === "USR-owner1" ? "USR-owner2" : "USR-owner1"
    const emails = [`${id.toLowerCase()}@example.test`, `${other.toLowerCase()}@example.test`]
    // Owner-query failure: nothing enqueued, zero delivery.
    let failures = 0
    let queries = 0
    const zero = await notifyOwnersAndTargetFlow({
      listOwnerEmails: async () => { queries += 1; throw new Error("owner query down") },
      sendToRecipient: async () => ({ sent: true }),
      onFailure: () => { failures += 1 },
      sleep: async () => {},
    }, null)
    assert.deepEqual([zero.recipients, zero.sent, zero.incomplete], [0, 0, true], id)
    assert.equal(notifyDeliveryIncomplete(zero), true)
    assert.equal(queries, 3, "owner query retried bounded")
    assert.equal(failures, 1, "one aggregate failure signal (R551F-4)")
    // Per-recipient outbox failure: other owner still sent, partial.
    const partial = await notifyOwnersAndTargetFlow({
      listOwnerEmails: async () => emails,
      sendToRecipient: async (to) => {
        if (to.startsWith(id.toLowerCase())) throw new Error("outbox down")
        return { sent: true }
      },
      onFailure: () => { failures += 1 },
    }, null)
    // R571O-1: partial send is incomplete + obligation-backed
    assert.deepEqual([partial.recipients, partial.sent, partial.incomplete], [2, 1, true], id)
    assert.equal(notifyDeliveryIncomplete(partial), true)
    // Provider-reported unsent (no throw) is also partial.
    const unsent = await notifyOwnersAndTargetFlow({
      listOwnerEmails: async () => emails,
      sendToRecipient: async (to) => ({ sent: !to.startsWith(id.toLowerCase()) }),
    }, null)
    assert.deepEqual([unsent.recipients, unsent.sent, unsent.incomplete], [2, 1, true], id)
    // Full delivery is complete.
    const full = await notifyOwnersAndTargetFlow({
      listOwnerEmails: async () => emails,
      sendToRecipient: async () => ({ sent: true }),
    }, null)
    assert.deepEqual([full.recipients, full.sent, full.incomplete], [2, 2, undefined], id)
    assert.equal(notifyDeliveryIncomplete(full), false)
  }
  // Production adapter returns counts to the flow (source pin).
  const server = read("lib/auth-server.ts")
  assert.match(server, /return notifyOwnersAndTarget\(actor, null,/)
  assert.match(server, /notifyOwnersAndTargetFlow\(\{/)
})

test("R546-1 step-up threshold: zero/partial delivery signals notify-failed, both owners", async () => {
  const h = await stepUpHarness()
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      for (const delivery of [{ recipients: 0, sent: 0 }, { recipients: 2, sent: 1 }]) {
        await h.db.query("DELETE FROM workbench_rate_limits")
        h.operational.length = 0
        for (let i = 0; i < 19; i++) await h.attempt(id, "wrong-password")
        const deps: any = { ...h.deps, notifyThreshold: async () => delivery }
        assert.deepEqual(
          await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r546-1", deps),
          { ok: false, reason: "required" })
        assert.equal(await h.storedCount(id), 20, "cap held despite notify failure")
        assert.ok(h.operational.some(
          ([e, a]) => e === "workbench-stepup-notify-failed" && a === id),
          `${id} delivery ${JSON.stringify(delivery)} signalled, not swallowed`)
      }
    }
  } finally { await h.db.close() }
})

test("R546-2 combined faults at counts 1/20/21 and success accumulation, both owners", async () => {
  const h = await stepUpHarness()
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      // Count 1: hash fault + release failure holds 1, no notify yet.
      await h.db.query("DELETE FROM workbench_rate_limits")
      h.notifications.length = 0; h.operational.length = 0
      let deps: any = { ...h.deps,
        comparePassword: async () => { throw new Error("compare down") },
        release: async () => { throw new Error("release down") } }
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r546-2-c1", deps)
      assert.equal(await h.storedCount(id), 1, `${id} held reservation counted`)
      assert.equal(h.notifications.length, 0, "cap not reached, no threshold notify")
      assert.ok(h.operational.some(([e]) => e === "workbench-stepup-release-failed"))
      assert.ok((await h.auditRows(id)).some(
        (r) => r.detail === "ctx:r546-2-c1 fault:compare reservation-held"))
      // Count 20: fault + release failure notifies threshold once.
      await h.db.query("DELETE FROM workbench_rate_limits")
      h.notifications.length = 0; h.operational.length = 0
      for (let i = 0; i < 19; i++) await h.attempt(id, "wrong-password")
      h.notifications.length = 0
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r546-2-c20", deps)
      assert.equal(await h.storedCount(id), 20)
      assert.equal(h.notifications.filter(([a]) => a === id).length, 1,
        `${id} capped owner notified despite combined fault`)
      // Count 21 blocked + release failure: inflated, audited,
      // signalled, no repeat notify, compare never reached.
      const comparesBefore = h.compares.get(`hash-${id}`) ?? 0
      deps = { ...h.deps, release: async () => { throw new Error("release down") } }
      await verifyStepUpFlow(h.actor(id), "correct-password", "ctx:r546-2-c21", deps)
      assert.equal(await h.storedCount(id), 21, "blocked release failure inflates visibly")
      assert.equal(h.notifications.filter(([a]) => a === id).length, 1, "no repeat notify")
      assert.equal(h.compares.get(`hash-${id}`) ?? 0, comparesBefore, "blocked never compared")
      assert.ok((await h.auditRows(id)).some(
        (r) => r.action === "step-up-rate-limited" && r.detail === "ctx:r546-2-c21"))
      // Repeated success + release failure accumulates and notifies at cap.
      await h.db.query("DELETE FROM workbench_rate_limits")
      h.notifications.length = 0
      for (let i = 1; i <= 20; i++) {
        assert.deepEqual(
          await verifyStepUpFlow(h.actor(id), "correct-password", "ctx:r546-2-ok", deps),
          { ok: true }, `${id} success ${i} still succeeds`)
        assert.equal(await h.storedCount(id), i)
        assert.equal(h.notifications.length, i === 20 ? 1 : 0,
          `${id} notify only when held count reaches cap (${i})`)
      }
      assert.deepEqual(
        await verifyStepUpFlow(h.actor(id), "correct-password", "ctx:r546-2-ok21", h.deps),
        { ok: false, reason: "required" }, `${id} capped after accumulation, bounded by window`)
    }
  } finally { await h.db.close() }
})

test("R546-3 empty reserve row is a hard error; ambiguous reserve reconciled, both owners", async () => {
  for (const bad of [undefined, null, {}, { count: 0, window_start: "w" },
    { count: 1.5, window_start: "w" }, { count: 1 }, { count: "x", window_start: "w" }])
    assert.throws(() => parseRateLimitReserveRow(bad as any), /no valid row/)
  assert.deepEqual(parseRateLimitReserveRow({ count: 1, window_start: "w1" }),
    { count: 1, windowStart: "w1" })
  const server = read("lib/auth-server.ts")
  assert.doesNotMatch(server, /rows\[0\]\?\.count \?\? 0/,
    "production reserve/count never maps empty RETURNING to 0")
  const h = await stepUpHarness()
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      // Commit-then-throw at threshold: slot burned, owners notified,
      // ambiguous audit + signals, generic failure.
      await h.db.query("DELETE FROM workbench_rate_limits")
      h.notifications.length = 0; h.operational.length = 0
      for (let i = 0; i < 19; i++) await h.attempt(id, "wrong-password")
      h.notifications.length = 0; h.operational.length = 0
      const commitThenThrow: any = { ...h.deps,
        reserve: async (actorId: string, attemptId: string) => {
          await h.deps.reserve(actorId, attemptId)
          throw new Error("response lost after commit")
        } }
      assert.deepEqual(
        await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r546-3", commitThenThrow),
        { ok: false, reason: "required" })
      assert.equal(await h.storedCount(id), 20, `${id} committed reservation not assumed away`)
      assert.equal(h.notifications.filter(([a]) => a === id).length, 1,
        `${id} threshold reconciled and notified`)
      assert.ok(h.operational.some(([e]) => e === "workbench-stepup-reserve-ambiguous"))
      assert.ok((await h.auditRows(id)).some(
        (r) => r.detail === "ctx:r546-3 fault:reserve-ambiguous"))
      // Throw with no commit below threshold: no slot, no notify.
      await h.db.query("DELETE FROM workbench_rate_limits")
      h.notifications.length = 0
      const noCommit: any = { ...h.deps,
        reserve: async () => { throw new Error("db down") } }
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r546-3b", noCommit)
      assert.equal(await h.storedCount(id), 0)
      assert.equal(h.notifications.length, 0)
      // Malformed reserve result (count 0) fails closed as ambiguous.
      const malformed: any = { ...h.deps,
        reserve: async () => ({ count: 0, windowStart: null }) }
      assert.deepEqual(
        await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r546-3c", malformed),
        { ok: false, reason: "required" })
      assert.ok((await h.auditRows(id)).some(
        (r) => r.detail === "ctx:r546-3c fault:reserve-ambiguous"))
      // Reconciliation read failure is signalled, still fail-closed.
      const reconcileDown: any = { ...noCommit,
        attemptEvidence: async () => { throw new Error("state down") } }
      h.operational.length = 0
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r546-3d", reconcileDown)
      assert.ok(h.operational.some(
        ([e]) => e === "workbench-stepup-reserve-reconcile-failed"))
    }
  } finally { await h.db.close() }
})

test("R546-4 fault budget bounds repeated faults; throwing logOperational, both owners", async () => {
  const h = await stepUpHarness()
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      await h.db.query("DELETE FROM workbench_rate_limits")
      h.notifications.length = 0; h.operational.length = 0
      const faultDeps: any = { ...h.deps,
        comparePassword: async () => { throw new Error("compare down") } }
      // Within budget: faults release, cap not burned, no notify.
      for (let i = 1; i <= STEP_UP_FAULT_MAX_ATTEMPTS; i++) {
        await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r546-4", faultDeps)
        assert.equal(await h.storedCount(id), 0, `${id} fault ${i} within budget released`)
      }
      assert.equal(h.notifications.length, 0)
      // Beyond budget: reservations retained, bounded by main cap,
      // threshold notified once, then blocked without compare.
      for (let i = 1; i <= STEP_UP_MAX_ATTEMPTS; i++) {
        await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r546-4", faultDeps)
        assert.equal(await h.storedCount(id), i, `${id} excess fault ${i} retained`)
      }
      assert.equal(h.notifications.filter(([a]) => a === id).length, 1,
        `${id} fault-driven cap notified once`)
      assert.ok(h.operational.some(
        ([e]) => e === "workbench-stepup-fault-budget-exhausted"))
      assert.ok((await h.auditRows(id)).some(
        (r) => r.detail.includes("fault-budget-exhausted reservation-held")))
      const comparesBefore = h.compares.get(`hash-${id}`) ?? 0
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r546-4-blocked", h.deps)
      assert.equal(await h.storedCount(id), STEP_UP_MAX_ATTEMPTS)
      assert.equal(h.compares.get(`hash-${id}`) ?? 0, comparesBefore,
        "blocked after fault budget never compared")
      // Fault-budget counter failure: retain reservation, signal.
      await h.db.query("DELETE FROM workbench_rate_limits")
      h.operational.length = 0
      const budgetDown: any = { ...faultDeps,
        reserveFault: async () => { throw new Error("budget down") } }
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r546-4b", budgetDown)
      assert.equal(await h.storedCount(id), 1, `${id} uncountable fault retained fail-closed`)
      assert.ok(h.operational.some(([e]) => e === "workbench-stepup-fault-budget-failed"))
      // Throwing operational logger cannot suppress audit/notify/result.
      await h.db.query("DELETE FROM workbench_rate_limits")
      h.notifications.length = 0
      for (let i = 0; i < 19; i++) await h.attempt(id, "wrong-password")
      h.notifications.length = 0
      const throwingOps: any = { ...h.deps,
        audit: async () => { throw new Error("audit down") },
        logOperational: () => { throw new Error("ops logger down") } }
      assert.deepEqual(
        await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r546-4c", throwingOps),
        { ok: false, reason: "required" })
      assert.equal(await h.storedCount(id), 20)
      assert.equal(h.notifications.filter(([a]) => a === id).length, 1,
        `${id} throwing logOperational cannot suppress threshold notify`)
    }
  } finally { await h.db.close() }
})

test("R551C-1 release verification: zero-row/mismatched window, counts 1 and 20, both owners", async () => {
  assert.equal(verifyRateLimitRelease(
    [{ count: 19, window_start: "w1" }], "w1", null), true)
  assert.equal(verifyRateLimitRelease([], "w1",
    { count: 20, windowStart: "w1" }), false, "same window still held")
  assert.equal(verifyRateLimitRelease([], "w1",
    { count: 0, windowStart: "w1" }), true, "already released")
  assert.equal(verifyRateLimitRelease([], "w1",
    { count: 3, windowStart: "w2" }), true, "window rolled over")
  assert.equal(verifyRateLimitRelease([], "w1", null), true, "expired")
  assert.throws(() => verifyRateLimitRelease(
    [{ count: 1, window_start: "w2" }], "w1", null), /mismatched/)
  assert.match(RATE_LIMIT_RELEASE_SQL, /RETURNING count, window_start/)
  const h = await stepUpHarness()
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      for (const target of [1, 20]) {
        await h.db.query("DELETE FROM workbench_rate_limits")
        h.notifications.length = 0; h.operational.length = 0
        for (let i = 1; i < target; i++) await h.attempt(id, "wrong-password")
        // Release reports not-released (zero-row same window): held.
        const deps: any = { ...h.deps,
          comparePassword: async () => { throw new Error("compare down") },
          release: async () => false }
        await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r551c-1", deps)
        assert.equal(await h.storedCount(id), target, `${id} held at ${target}`)
        assert.equal(h.notifications.length, target === 20 ? 1 : 0,
          `${id} held-at-cap notified, count 1 not`)
        assert.ok(h.operational.some(
          ([e]) => e === "workbench-stepup-release-failed"))
      }
    }
  } finally { await h.db.close() }
})

test("R551C-2 state parser count 0; ambiguous reconcile window-tied, both owners", async () => {
  assert.deepEqual(parseRateLimitStateRow({ count: 0, window_start: "w" }),
    { count: 0, windowStart: "w" })
  assert.throws(() => parseRateLimitStateRow({ count: -1, window_start: "w" }))
  const h = await stepUpHarness()
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      // Pre already at cap, ambiguous throw, post still cap: no duplicate.
      await h.db.query("DELETE FROM workbench_rate_limits")
      for (let i = 0; i < 20; i++) await h.attempt(id, "wrong-password")
      h.notifications.length = 0
      const noCommit: any = { ...h.deps,
        reserve: async () => { throw new Error("db down") } }
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r551c-2a", noCommit)
      assert.equal(h.notifications.length, 0, `${id} pre-existing cap not re-notified`)
      // Pre 19, commit to 20, concurrent release back to 19: notify.
      await h.db.query("DELETE FROM workbench_rate_limits")
      for (let i = 0; i < 19; i++) await h.attempt(id, "wrong-password")
      h.notifications.length = 0
      const commitRelease: any = { ...h.deps,
        reserve: async (actorId: string, attemptId: string) => {
        const r = await h.deps.reserve(actorId, attemptId)
        await h.deps.release(actorId, r.windowStart)
        throw new Error("response lost")
      } }
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r551c-2b", commitRelease)
      assert.equal(await h.storedCount(id), 19)
      assert.equal(h.notifications.filter(([a]) => a === id).length, 1,
        `${id} 20->19 race notified from attempt evidence, not count inference`)
    }
  } finally { await h.db.close() }
})

test("R551C-3 governance notify: owner-query retry, fallback durable, incomplete flagged", async () => {
  for (const id of ["USR-owner1", "USR-owner2"]) {
    let calls = 0
    const recovered = await notifyOwnersAndTargetFlow({
      listOwnerEmails: async () => {
        calls += 1
        if (calls < 3) throw new Error("owner query down")
        return ["usr-owner1@example.test", "usr-owner2@example.test"]
      },
      sendToRecipient: async () => ({ sent: true }),
      sleep: async () => {},
      fallbackEmails: [`${id.toLowerCase()}@example.test`],
    }, null)
    assert.deepEqual([recovered.recipients, recovered.sent, recovered.incomplete], [2, 2, undefined], id)
    assert.ok(recovered.eventId, `${id} event identity bound`)
    const sentTo: string[] = []
    const fallback = await notifyOwnersAndTargetFlow({
      listOwnerEmails: async () => { throw new Error("owner query down") },
      sendToRecipient: async (to) => { sentTo.push(to); return { sent: true } },
      sleep: async () => {},
      fallbackEmails: [`${id.toLowerCase()}@example.test`],
    }, "target@example.test")
    assert.equal(fallback.incomplete, true, id)
    assert.equal(notifyDeliveryIncomplete(fallback), true)
    assert.deepEqual(sentTo.sort(),
      [`${id.toLowerCase()}@example.test`, "target@example.test"].sort(),
      `${id} durable rows for known addresses, notice not vanished`)
  }
  const server = read("lib/auth-server.ts")
  assert.equal((server.match(/signalGovernanceNotify\(await notifyOwnersAndTarget/g) ?? []).length, 5,
    "all five governance callers signal incomplete delivery")
  assert.match(server, /workbench-governance-notify-incomplete/)
  assert.match(server, /fallbackEmails: actor \? \[actor\.email\] : \[\]/)
})

test("R551C-4 fault budget aligned to main window, both owners", async () => {
  const h = await stepUpHarness()
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      await h.db.query("DELETE FROM workbench_rate_limits")
      const faultDeps: any = { ...h.deps,
        comparePassword: async () => { throw new Error("compare down") } }
      for (let i = 0; i < STEP_UP_FAULT_MAX_ATTEMPTS; i++)
        await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r551c-4", faultDeps)
      assert.equal(await h.storedCount(id), 0, `${id} budget spent, released`)
      // Exhausted in this main window: next fault retained.
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r551c-4", faultDeps)
      assert.equal(await h.storedCount(id), 1, `${id} excess retained`)
      // Main window rolls over: fresh fault budget, fault releases again
      // (old independent fault window would still be exhausted).
      await h.db.query(
        `UPDATE workbench_rate_limits SET window_start = NOW() - make_interval(secs => $1)
         WHERE key_hash = $2`, [STEP_UP_WINDOW_SECONDS + 60, h.keyHash(id)])
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r551c-4b", faultDeps)
      assert.equal(await h.storedCount(id), 0,
        `${id} fresh main window rehabilitates fault budget`)
    }
  } finally { await h.db.close() }
})

test("R551F-1 incomplete obligation persisted and missing owner recovered, both directions", async () => {
  const { db, seedUser } = await outboxDb()
  try {
    await seedUser("USR-owner1"); await seedUser("USR-owner2")
    for (const actor of ["USR-owner1", "USR-owner2"]) {
      const other = actor === "USR-owner1" ? "USR-owner2" : "USR-owner1"
      const actorEmail = `${actor.toLowerCase()}@example.test`
      const otherEmail = `${other.toLowerCase()}@example.test`
      const subject = `governance ${actor}`; const body = `notice ${actor}`
      await db.query("DELETE FROM workbench_notification_outbox")
      // Fallback: owner query down, actor reached, obligation persisted.
      const sentTo: string[] = []
      const delivery = await notifyOwnersAndTargetFlow({
        listOwnerEmails: async () => { throw new Error("owner query down") },
        sendToRecipient: async (to, eventId) => {
          sentTo.push(to)
          await db.query(NOTIFICATION_OUTBOX_INSERT_SQL,
            [`OB-${actor}-${to}`, "owner-change", to, subject, body, eventId])
          // Production sendViaOutbox marks the row sent (R571P-1:
          // only sent rows count as coverage).
          await db.query(
            "UPDATE workbench_notification_outbox SET status='sent' WHERE id=$1",
            [`OB-${actor}-${to}`])
          return { sent: true }
        },
        sleep: async () => {},
        fallbackEmails: [actorEmail],
        persistIncompleteObligation: async (eventId) => {
          const r = await db.query(NOTIFICATION_OWNER_OBLIGATION_INSERT_SQL,
            [`OBL-${actor}`, subject, body, eventId])
          return r.rows.length === 1
        },
      }, null)
      assert.equal(delivery.incomplete, true, actor)
      assert.deepEqual(sentTo, [actorEmail], `${actor} fallback reached actor only`)
      const obligation = (await db.query(
        "SELECT recipient,status FROM workbench_notification_outbox WHERE id=$1",
        [`OBL-${actor}`])).rows[0] as any
      assert.deepEqual([obligation.recipient, obligation.status],
        [OWNER_OBLIGATION_RECIPIENT, "pending"], `${actor} obligation durable`)
      // Recovery after query heals: only the missing owner is sent,
      // covered actor is not duplicated.
      const recoveredTo: string[] = []
      const recovery = await recoverOwnerObligationFlow({
        listOwnerEmails: async () => [actorEmail, otherEmail],
        coveredRecipients: async () => {
          const r = await db.query(NOTIFICATION_OWNER_COVERED_SQL,
            [delivery.eventId])
          return r.rows.map((x: any) => x.recipient)
        },
        sendToRecipient: async (to) => { recoveredTo.push(to); return { sent: true } },
      })
      assert.deepEqual(recovery, { complete: true, recovered: 1 }, actor)
      assert.deepEqual(recoveredTo, [otherEmail],
        `${actor} missing owner recovered, covered owner not duplicated`)
      // Still-unavailable owner set: not complete, requeue fenced
      // and attempts reset so it cannot dead-letter in an outage.
      await db.query("UPDATE workbench_notification_outbox SET next_attempt_at=NOW()-interval '1 minute' WHERE id=$1", [`OBL-${actor}`])
      await db.query(NOTIFICATION_OUTBOX_CLAIM_SQL, [10, "claim-obl"])
      const requeued = await db.query(NOTIFICATION_OWNER_OBLIGATION_REQUEUE_SQL,
        [`OBL-${actor}`, "claim-obl", "owner-set-unavailable"])
      assert.equal(requeued.rows.length, 1, actor)
      const after = (await db.query(
        "SELECT status,attempts,claim_token,next_attempt_at>NOW() AS backed_off FROM workbench_notification_outbox WHERE id=$1",
        [`OBL-${actor}`])).rows[0] as any
      assert.deepEqual([after.status, after.attempts, after.claim_token, after.backed_off],
        ["failed", 0, null, true], `${actor} obligation requeued, not dead-lettered`)
      const down = await recoverOwnerObligationFlow({
        listOwnerEmails: async () => { throw new Error("still down") },
        coveredRecipients: async () => [],
        sendToRecipient: async () => ({ sent: true }),
      })
      assert.deepEqual(down, { complete: false, recovered: 0 }, actor)
    }
    // WB110: retry entrypoint moved to lib/outbox-entrypoints.ts;
    // persistIncompleteObligation stays in auth-server notify path.
    const server = read("lib/outbox-entrypoints.ts")
    assert.match(server, /OWNER_OBLIGATION_RECIPIENT/)
    assert.match(server, /recoverOwnerObligationFlow\(\{/)
    assert.match(read("lib/auth-server.ts"),
      /persistIncompleteObligation/)
  } finally { await db.close() }
})

test("R551F-2 ambiguous reserve: evidence distinguishes no-commit, commit, evidence-down", async () => {
  const h = await stepUpHarness()
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      await h.db.query("DELETE FROM workbench_rate_limits")
      for (let i = 0; i < 19; i++) await h.attempt(id, "wrong-password")
      h.notifications.length = 0; h.operational.length = 0
      // No commit at pre=19/post=19: no false cap alert.
      const noCommit: any = { ...h.deps,
        reserve: async () => { throw new Error("db down before commit") } }
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r551f-2a", noCommit)
      assert.equal(await h.storedCount(id), 19, id)
      assert.equal(h.notifications.length, 0, `${id} no-commit sends no false alert`)
      // Commit to exactly 20 then response lost: evidence notifies once.
      const commitThrow: any = { ...h.deps,
        reserve: async (actorId: string, attemptId: string) => {
          await h.deps.reserve(actorId, attemptId)
          throw new Error("response lost after commit")
        } }
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r551f-2b", commitThrow)
      assert.equal(await h.storedCount(id), 20, id)
      assert.equal(h.notifications.filter(([a]) => a === id).length, 1,
        `${id} committed crossing notified from evidence`)
      // Evidence read down: signalled, no silent duplicate/false alert.
      h.notifications.length = 0; h.operational.length = 0
      const evidenceDown: any = { ...noCommit,
        attemptEvidence: async () => { throw new Error("evidence down") } }
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r551f-2c", evidenceDown)
      assert.equal(h.notifications.length, 0, id)
      assert.ok(h.operational.some(
        ([e]) => e === "workbench-stepup-reserve-reconcile-failed"), id)
    }
  } finally { await h.db.close() }
})

test("R551F-3 canonical fault-window identity, missing rejected, bounded cleanup", async () => {
  assert.equal(
    stepUpFaultBudgetKey("USR-owner1", "2027-01-02T00:00:00.000Z"),
    stepUpFaultBudgetKey("USR-owner1", "2027-01-02T05:30:00+05:30"),
    "equivalent instants share one fault budget")
  assert.equal(canonicalWindowStart("2027-01-02T00:00:00Z"),
    "2027-01-02T00:00:00.000Z")
  for (const bad of [null, undefined, "", "  ", "not-a-time"])
    assert.throws(() => stepUpFaultBudgetKey("USR-owner1", bad as any),
      JSON.stringify(bad))
  const { db } = await outboxDb()
  try {
    await db.query(
      `INSERT INTO workbench_rate_limits (key_hash, window_start, count) VALUES
       ('old-fault', NOW() - interval '3 hours', 5),
       ('old-attempt', NOW() - interval '2 hours 1 minute', 20),
       ('live', NOW() - interval '10 minutes', 3)`)
    const cleaned = await db.query(RATE_LIMIT_CLEANUP_SQL)
    assert.equal(cleaned.rows.length, 2, "expired per-window rows cleaned")
    const left = await db.query("SELECT key_hash FROM workbench_rate_limits")
    assert.deepEqual(left.rows.map((r: any) => r.key_hash), ["live"],
      "live window row untouched")
  } finally { await db.close() }
  assert.doesNotMatch(read("lib/auth-server.ts"), /mainWindowStart \?\? "unknown"/)
})

test("R551F-4 malformed owner row cannot suppress healthy owner, both directions", async () => {
  for (const healthy of ["usr-owner1@example.test", "usr-owner2@example.test"]) {
    let failures = 0; const sentTo: string[] = []; const sleeps: number[] = []
    const delivery = await notifyOwnersAndTargetFlow({
      listOwnerEmails: async () => [null, 42, "bad\r\n@x", healthy] as any,
      sendToRecipient: async (to) => { sentTo.push(to); return { sent: true } },
      onFailure: () => { failures += 1 },
      sleep: async (ms) => { sleeps.push(ms) },
      fallbackEmails: ["fallback@example.test"],
      persistIncompleteObligation: async () => true,
    }, null)
    assert.deepEqual(sentTo, [healthy], `${healthy} preserved despite corrupt rows`)
    assert.equal(delivery.incomplete, true, "dropped owner row flagged incomplete")
    assert.equal(failures, 0, "corrupt row does not burn query retries")
    assert.deepEqual(sleeps, [])
  }
  // Persistent query failure: bounded backoff, ONE aggregate signal.
  let failures = 0; const sleeps: number[] = []
  const delivery = await notifyOwnersAndTargetFlow({
    listOwnerEmails: async () => { throw new Error("owner query down") },
    sendToRecipient: async () => ({ sent: true }),
    onFailure: () => { failures += 1 },
    sleep: async (ms) => { sleeps.push(ms) },
    fallbackEmails: ["usr-owner1@example.test"],
    persistIncompleteObligation: async () => true,
  }, null)
  assert.equal(delivery.incomplete, true)
  assert.deepEqual(sleeps, [100, 200], "bounded retry backoff")
  assert.equal(failures, 1, "one aggregate owner-query failure signal")
  assert.deepEqual(dedupeRecipients([null, 42, {}, " A@Example.test ", "a@example.test"]),
    ["A@Example.test"], "per-element sanitisation")
})

test("R551J-1/K-2 recovery: malformed owner or failed send keeps obligation incomplete, both directions", async () => {
  for (const healthy of ["usr-owner1@example.test", "usr-owner2@example.test"]) {
    // Malformed second owner row: healthy missing owner still sent,
    // but obligation must NOT finalise complete (R551J-1).
    let failures = 0; const sentTo: string[] = []
    const malformed = await recoverOwnerObligationFlow({
      listOwnerEmails: async () => [healthy, "bad\r\n@x", 42] as any,
      coveredRecipients: async () => [],
      sendToRecipient: async (to) => { sentTo.push(to); return { sent: true } },
      onFailure: () => { failures += 1 },
    })
    assert.deepEqual(sentTo, [healthy], healthy)
    assert.equal(malformed.complete, false, `${healthy} malformed owner keeps incomplete`)
    assert.ok(failures >= 1, "malformed owner signalled")
    // Duplicate/case-variant rows are dedupe, not malformed (R551J-3).
    const dup = await recoverOwnerObligationFlow({
      listOwnerEmails: async () => [healthy, healthy.toUpperCase(), ` ${healthy} `],
      coveredRecipients: async () => [],
      sendToRecipient: async () => ({ sent: true }),
    })
    assert.deepEqual(dup, { complete: false, recovered: 1 }, `${healthy} duplicate owner identities never falsely complete (R581-1130-3)`)
    // Send throw / sent:false must not finalise (R551K-2).
    for (const send of [
      async () => { throw new Error("outbox down") },
      async () => ({ sent: false }),
    ]) {
      const failed = await recoverOwnerObligationFlow({
        listOwnerEmails: async () => [healthy],
        coveredRecipients: async () => [],
        sendToRecipient: send as any,
      })
      assert.equal(failed.complete, false, `${healthy} failed send incomplete`)
    }
  }
})

test("R551J-3/R581-1130-3 recipient accounting: duplicate owners incomplete, malformed target flagged, both directions", async () => {
  assert.deepEqual(
    classifyRecipients(["A@Example.test", "a@example.test", "bad", null, "b@example.test"]),
    { recipients: ["A@Example.test", "b@example.test"], malformed: 2, duplicates: 1 })
  for (const healthy of ["usr-owner1@example.test", "usr-owner2@example.test"]) {
    const other = healthy.includes("owner1")
      ? "usr-owner2@example.test" : "usr-owner1@example.test"
    const dup = await notifyOwnersAndTargetFlow({
      listOwnerEmails: async () => [healthy, healthy.toUpperCase(), other],
      sendToRecipient: async () => ({ sent: true }),
      sleep: async () => {},
    }, healthy.toUpperCase())
    assert.equal(dup.incomplete, true, `${healthy} duplicate owner identities incomplete (R581-1130-3)`)
    assert.equal(dup.recipients, 2, healthy)
    const sentTo: string[] = []
    const badTarget = await notifyOwnersAndTargetFlow({
      listOwnerEmails: async () => [healthy, other],
      sendToRecipient: async (to) => { sentTo.push(to); return { sent: true } },
      sleep: async () => {},
      persistIncompleteObligation: async () => true,
    }, "bad\r\n@x")
    assert.equal(badTarget.incomplete, true, `${healthy} malformed target flagged`)
    assert.deepEqual(sentTo.sort(), [healthy, other].sort(), "owners still notified")
  }
})

test("R551J-2/K-1/K-3 event-bound coverage: repeat notice and dead row do not cover, obligation leased", async () => {
  const { db } = await outboxDb()
  try {
    const subject = "governance repeat"; const body = "identical notice"
    // Event A reached owner1; identical event B must not inherit it.
    await db.query(NOTIFICATION_OUTBOX_INSERT_SQL,
      ["OB-evA-owner1", "owner-change", "usr-owner1@example.test", subject, body, "11111111-1111-4111-8111-111111111111"])
    await db.query("UPDATE workbench_notification_outbox SET status='sent' WHERE id='OB-evA-owner1'")
    // Event B row for owner2 dead-lettered: not covered (R551K-1).
    await db.query(NOTIFICATION_OUTBOX_INSERT_SQL,
      ["OB-evB-owner2", "owner-change", "usr-owner2@example.test", subject, body, "22222222-2222-4222-8222-222222222222"])
    await db.query("UPDATE workbench_notification_outbox SET status='dead' WHERE id='OB-evB-owner2'")
    const coveredB = await db.query(NOTIFICATION_OWNER_COVERED_SQL, ["22222222-2222-4222-8222-222222222222"])
    assert.deepEqual(coveredB.rows, [], "dead/repeat-event rows do not cover event B")
    const coveredA = await db.query(NOTIFICATION_OWNER_COVERED_SQL, ["11111111-1111-4111-8111-111111111111"])
    assert.deepEqual(coveredA.rows.map((r: any) => r.recipient),
      ["usr-owner1@example.test"], "event A coverage is event-bound")
    // Obligation carries the event id and is leased, not due
    // immediately, so a concurrent retry cannot race initial sends.
    await db.query(NOTIFICATION_OWNER_OBLIGATION_INSERT_SQL,
      ["OBL-evB", subject, body, "22222222-2222-4222-8222-222222222222"])
    const obl = (await db.query(
      `SELECT event_id, next_attempt_at > NOW() AS leased
       FROM workbench_notification_outbox WHERE id='OBL-evB'`)).rows[0] as any
    assert.deepEqual([obl.event_id, obl.leased], ["22222222-2222-4222-8222-222222222222", true])
    const server = read("lib/outbox-entrypoints.ts")
    assert.match(server, /row\.event_id/, "recovery joins covered on obligation event id")
  } finally { await db.close() }
})

test("R551J-4/K-4 attempt evidence shape validated and actor-bound, both owners", async () => {
  const h = await stepUpHarness()
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      for (const evidence of [
        { count: "20", windowStart: new Date().toISOString() },
        { count: Number.NaN, windowStart: new Date().toISOString() },
        { count: 19.5, windowStart: new Date().toISOString() },
        { count: 20, windowStart: null },
        { count: 20, windowStart: "not-a-time" },
        { count: 0, windowStart: new Date().toISOString() },
      ]) {
        h.notifications.length = 0; h.operational.length = 0
        const deps: any = { ...h.deps,
          reserve: async () => { throw new Error("response lost") },
          attemptEvidence: async () => evidence }
        await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r551j-4", deps)
        assert.equal(h.notifications.length, 0,
          `${id} invalid evidence ${JSON.stringify(evidence)} sends no alert`)
        assert.ok(h.operational.some(
          ([e]) => e === "workbench-stepup-reserve-reconcile-failed"),
          `${id} invalid evidence signalled`)
      }
    }
    // Marker is actor-bound and never overwritten by a later attempt.
    assert.doesNotMatch(RATE_LIMIT_RESERVE_ATTEMPT_SQL, /marker AS \([\s\S]*DO UPDATE/,
      "attempt marker upsert cannot overwrite/misattribute")
    assert.match(read("lib/auth-server.ts"), /ratelimit-attempt:\$\{actorId\}:\$\{attemptId\}/,
      "production marker key binds actor + attempt")
  } finally { await h.db.close() }
})

test("R571P-1 only sent covers; pending/failed in-flight retains obligation, dead re-sends, both directions", async () => {
  const { db } = await outboxDb()
  try {
    for (const [reached, missing] of [
      ["usr-owner1@example.test", "usr-owner2@example.test"],
      ["usr-owner2@example.test", "usr-owner1@example.test"],
    ]) {
      await db.query("DELETE FROM workbench_notification_outbox")
      const eventId = "33333333-3333-4333-8333-333333333333"
      await db.query(NOTIFICATION_OUTBOX_INSERT_SQL,
        ["OB-p1-reached", "owner-change", reached, "s", "b", eventId])
      await db.query("UPDATE workbench_notification_outbox SET status='sent' WHERE id='OB-p1-reached'")
      for (const status of ["pending", "failed", "dead", "sent"]) {
        await db.query("DELETE FROM workbench_notification_outbox WHERE id='OB-p1-missing'")
        await db.query(NOTIFICATION_OUTBOX_INSERT_SQL,
          ["OB-p1-missing", "owner-change", missing, "s", "b", eventId])
        await db.query(
          "UPDATE workbench_notification_outbox SET status=$1, attempts=$2 WHERE id='OB-p1-missing'",
          [status, status === "dead" ? 5 : 1])
        const covered = await db.query(NOTIFICATION_OWNER_COVERED_SQL, [eventId])
        const inflight = await db.query(NOTIFICATION_OWNER_INFLIGHT_SQL, [eventId])
        assert.deepEqual(covered.rows.map((r: any) => r.recipient).sort(),
          status === "sent" ? [missing, reached].sort() : [reached],
          `${status} must ${status === "sent" ? "" : "not "}count as covered`)
        assert.deepEqual(inflight.rows.map((r: any) => r.recipient),
          status === "pending" || status === "failed" ? [missing] : [],
          `${status} in-flight accounting`)
        const sentTo: string[] = []
        const recovery = await recoverOwnerObligationFlow({
          listOwnerEmails: async () => [reached, missing],
          coveredRecipients: async () => covered.rows.map((r: any) => r.recipient),
          inFlightRecipients: async () => inflight.rows.map((r: any) => r.recipient),
          sendToRecipient: async (to) => { sentTo.push(to); return { sent: true } },
        })
        if (status === "pending" || status === "failed") {
          assert.deepEqual(sentTo, [], `${status} row is retried, not duplicated`)
          assert.equal(recovery.complete, false,
            `${status} obligation retained until sent or dead`)
        } else if (status === "dead") {
          assert.deepEqual(sentTo, [missing], "dead row re-sent by recovery")
          assert.equal(recovery.complete, true)
        } else {
          assert.deepEqual(sentTo, [], "sent coverage completes without duplicate")
          assert.equal(recovery.complete, true)
        }
      }
    }
    const server = read("lib/outbox-entrypoints.ts")
    assert.match(server, /NOTIFICATION_OWNER_INFLIGHT_SQL/)
    assert.match(server, /inFlightRecipients/)
  } finally { await db.close() }
})

test("R571P-2 legacy NULL event obligation gets durable UUID on first claim, no indefinite resend, both directions", async () => {
  const { db } = await outboxDb()
  try {
    for (const [reached, missing] of [
      ["usr-owner1@example.test", "usr-owner2@example.test"],
      ["usr-owner2@example.test", "usr-owner1@example.test"],
    ]) {
      await db.query("DELETE FROM workbench_notification_outbox")
      // Legacy: reached owner row + obligation both NULL event_id.
      await db.query(NOTIFICATION_OUTBOX_INSERT_SQL,
        ["OB-p2-legacy", "owner-change", reached, "s", "b", null])
      await db.query("UPDATE workbench_notification_outbox SET status='sent' WHERE id='OB-p2-legacy'")
      await db.query(NOTIFICATION_OWNER_OBLIGATION_INSERT_SQL,
        ["OBL-p2", "s", "b", null])
      await db.query(
        "UPDATE workbench_notification_outbox SET next_attempt_at=NOW()-interval '1 minute' WHERE id='OBL-p2'")
      const claimed = await db.query(NOTIFICATION_OUTBOX_CLAIM_SQL, [10, "claim-p2"])
      assert.ok(claimed.rows.some((r: any) => r.id === "OBL-p2"), "obligation claimed")
      const assignedId = "44444444-4444-4444-8444-444444444444"
      // Wrong claim token cannot assign; holder assigns exactly once.
      assert.equal((await db.query(NOTIFICATION_OWNER_OBLIGATION_ASSIGN_EVENT_SQL,
        ["OBL-p2", "claim-other", assignedId])).rows.length, 0)
      const assigned = await db.query(NOTIFICATION_OWNER_OBLIGATION_ASSIGN_EVENT_SQL,
        ["OBL-p2", "claim-p2", assignedId])
      assert.deepEqual(assigned.rows.map((r: any) => r.event_id), [assignedId])
      // Re-assigning a now-canonical event is a no-op (stable identity).
      assert.equal((await db.query(NOTIFICATION_OWNER_OBLIGATION_ASSIGN_EVENT_SQL,
        ["OBL-p2", "claim-p2", "55555555-5555-4555-8555-555555555555"])).rows.length, 0)
      // First recovery: NULL legacy row covers nobody, both owners
      // get a UUID-bound row (bounded at-least-once duplicate).
      const firstSent: string[] = []
      const first = await recoverOwnerObligationFlow({
        listOwnerEmails: async () => [reached, missing],
        coveredRecipients: async () =>
          (await db.query(NOTIFICATION_OWNER_COVERED_SQL, [assignedId]))
            .rows.map((r: any) => r.recipient),
        inFlightRecipients: async () =>
          (await db.query(NOTIFICATION_OWNER_INFLIGHT_SQL, [assignedId]))
            .rows.map((r: any) => r.recipient),
        sendToRecipient: async (to) => {
          firstSent.push(to)
          await db.query(NOTIFICATION_OUTBOX_INSERT_SQL,
            [`OB-p2-${to}`, "owner-change", to, "s", "b", assignedId])
          await db.query(
            "UPDATE workbench_notification_outbox SET status='sent' WHERE id=$1",
            [`OB-p2-${to}`])
          return { sent: true }
        },
      })
      assert.deepEqual(firstSent.sort(), [missing, reached].sort())
      assert.equal(first.complete, true)
      // Second retry: UUID coverage complete, nobody re-sent.
      const secondSent: string[] = []
      const second = await recoverOwnerObligationFlow({
        listOwnerEmails: async () => [reached, missing],
        coveredRecipients: async () =>
          (await db.query(NOTIFICATION_OWNER_COVERED_SQL, [assignedId]))
            .rows.map((r: any) => r.recipient),
        inFlightRecipients: async () => [],
        sendToRecipient: async (to) => { secondSent.push(to); return { sent: true } },
      })
      assert.deepEqual(secondSent, [], "no indefinite legacy resend loop")
      assert.equal(second.complete, true)
    }
    const server = read("lib/outbox-entrypoints.ts")
    assert.match(server, /NOTIFICATION_OWNER_OBLIGATION_ASSIGN_EVENT_SQL/)
    assert.match(server, /isCanonicalEventId\(eventId\)/)
  } finally { await db.close() }
})

test("R571P-3 event id generated internally, caller override ignored, DB check rejects malformed", async () => {
  const { db } = await outboxDb()
  try {
    const deliveries: any[] = []
    for (const supplied of ["", "not-a-uuid", "66666666-6666-4666-8666-666666666666"]) {
      const sentEvents: string[] = []
      const delivery = await notifyOwnersAndTargetFlow({
        listOwnerEmails: async () => ["usr-owner1@example.test", "usr-owner2@example.test"],
        sendToRecipient: async (_to: string, eventId: string) => { sentEvents.push(eventId); return { sent: true } },
        // Caller override must be ignored (removed from the contract).
        eventId: supplied,
      } as any, null)
      assert.ok(isCanonicalEventId(delivery.eventId), `generated UUID, not ${supplied}`)
      assert.notEqual(delivery.eventId, supplied)
      assert.ok(sentEvents.every((e) => e === delivery.eventId))
      deliveries.push(delivery)
    }
    // Distinct identical notices never share an event identity.
    assert.equal(new Set(deliveries.map((d) => d.eventId)).size, deliveries.length)
    for (const bad of ["", "EV-A", "66666666-6666-1666-8666-666666666666",
      "66666666666646668666666666666666", "gggggggg-gggg-4ggg-8ggg-gggggggggggg"])
      assert.equal(isCanonicalEventId(bad), false, JSON.stringify(bad))
    assert.equal(isCanonicalEventId(null), false)
    // Database CHECK (migration 0008): empty/malformed rejected,
    // canonical + NULL (legacy) accepted.
    await assert.rejects(db.query(NOTIFICATION_OUTBOX_INSERT_SQL,
      ["OB-p3-bad", "owner-change", "o@example.test", "s", "b", ""]))
    await assert.rejects(db.query(NOTIFICATION_OUTBOX_INSERT_SQL,
      ["OB-p3-bad2", "owner-change", "o@example.test", "s", "b", "EV-A"]))
    await db.query(NOTIFICATION_OUTBOX_INSERT_SQL,
      ["OB-p3-ok", "owner-change", "o@example.test", "s", "b",
       "66666666-6666-4666-8666-666666666666"])
    await db.query(NOTIFICATION_OUTBOX_INSERT_SQL,
      ["OB-p3-null", "owner-change", "o@example.test", "s", "b", null])
    assert.doesNotMatch(read("lib/auth-flow.ts"), /deps\.eventId/,
      "no caller-overridable event identity remains")
  } finally { await db.close() }
})

test("R571P-4 obligation fenced until initial flow completes; slow send cannot be claimed mid-notify", async () => {
  const { db } = await outboxDb()
  try {
    for (const actor of ["usr-owner1@example.test", "usr-owner2@example.test"]) {
      await db.query("DELETE FROM workbench_notification_outbox")
      let releaseSend!: () => void
      const sendGate = new Promise<void>((r) => { releaseSend = r })
      let persistedEvent = ""
      const flow = notifyOwnersAndTargetFlow({
        listOwnerEmails: async () => { throw new Error("owner query down") },
        sleep: async () => {},
        fallbackEmails: [actor],
        persistIncompleteObligation: async (eventId) => {
          persistedEvent = eventId
          const r = await db.query(NOTIFICATION_OWNER_OBLIGATION_INSERT_SQL,
            [`OBL-p4-${actor}`, "s", "b", eventId])
          return r.rows.length === 1
        },
        completeIncompleteObligation: async (eventId) => {
          const r = await db.query(NOTIFICATION_OWNER_OBLIGATION_RELEASE_SQL, [eventId])
          return r.rows.length === 1
        },
        sendToRecipient: async () => { await sendGate; return { sent: true } },
      }, null)
      // Let the flow persist the obligation and enter the slow send.
      await new Promise((r) => setTimeout(r, 50))
      assert.ok(persistedEvent, `${actor} obligation persisted before sends`)
      // Simulate the old 5-minute lease expiring mid-send: still
      // not claimable (explicit-completion fence + longer fallback).
      await db.query(
        `UPDATE workbench_notification_outbox
         SET created_at = NOW() - interval '6 minutes',
             next_attempt_at = next_attempt_at - interval '6 minutes'
         WHERE id=$1`, [`OBL-p4-${actor}`])
      const midClaim = await db.query(NOTIFICATION_OUTBOX_CLAIM_SQL, [10, "claim-p4"])
      assert.ok(!midClaim.rows.some((r: any) => r.id === `OBL-p4-${actor}`),
        `${actor} obligation not claimed during initial send`)
      releaseSend()
      const delivery = await flow
      assert.equal(delivery.incomplete, true, actor)
      // Completion released the fence: now due for recovery.
      const afterClaim = await db.query(NOTIFICATION_OUTBOX_CLAIM_SQL, [10, "claim-p4b"])
      assert.ok(afterClaim.rows.some((r: any) => r.id === `OBL-p4-${actor}`),
        `${actor} obligation claimable after initial completion`)
    }
    const server = read("lib/auth-server.ts")
    assert.match(server, /completeIncompleteObligation/)
    assert.match(server, /NOTIFICATION_OWNER_OBLIGATION_RELEASE_SQL/)
    // Initial email send is hard-bounded far below the fallback lease.
    assert.match(read("lib/email-core.ts"), /EMAIL_SEND_TIMEOUT_MS = 10_000/)
  } finally { await db.close() }
})

test("R571P-5 marker collision detectable, stale evidence rejected, both owners", async () => {
  const h = await stepUpHarness()
  try {
    const { createHash } = await import("node:crypto")
    for (const id of ["USR-owner1", "USR-owner2"]) {
      await h.db.query("DELETE FROM workbench_rate_limits")
      // Pre-existing (stale/reused) marker for a known attempt id.
      const staleHash = createHash("sha256")
        .update(`ratelimit-attempt:${id}:reused-attempt`).digest("hex")
      await h.db.query(
        `INSERT INTO workbench_rate_limits (key_hash, window_start, count)
         VALUES ($1, NOW() - interval '2 hours', 20)`, [staleHash])
      const r = await h.db.query(RATE_LIMIT_RESERVE_ATTEMPT_SQL,
        [h.keyHash(id), STEP_UP_WINDOW_SECONDS, staleHash])
      const parsed = parseRateLimitReserveAttemptRow(r.rows[0] as any)
      assert.equal(parsed.count, 1, `${id} exact reserved count returned`)
      assert.equal(parsed.markerCollision, true,
        `${id} collision detectable, stale marker not silently reused`)
      const marker = await h.db.query(
        "SELECT count FROM workbench_rate_limits WHERE key_hash=$1", [staleHash])
      assert.equal((marker.rows[0] as any).count, 20, "stale marker untouched")
      // Fresh marker: no collision.
      await h.db.query("DELETE FROM workbench_rate_limits")
      const freshHash = createHash("sha256")
        .update(`ratelimit-attempt:${id}:fresh-attempt`).digest("hex")
      const r2 = await h.db.query(RATE_LIMIT_RESERVE_ATTEMPT_SQL,
        [h.keyHash(id), STEP_UP_WINDOW_SECONDS, freshHash])
      assert.equal(parseRateLimitReserveAttemptRow(r2.rows[0] as any).markerCollision,
        false, id)
      // Flow: collision at the cap notifies from the EXACT count,
      // signals operationally, and never reads stale evidence.
      await h.db.query("DELETE FROM workbench_rate_limits")
      for (let i = 0; i < 19; i++) await h.attempt(id, "wrong-password")
      h.notifications.length = 0; h.operational.length = 0
      let evidenceReads = 0
      const collisionDeps: any = { ...h.deps,
        reserve: async (actorId: string, attemptId: string) => {
          const res = await h.deps.reserve(actorId, attemptId)
          return { ...res, markerCollision: true }
        },
        attemptEvidence: async () => { evidenceReads += 1; return null } }
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r571p-5", collisionDeps)
      assert.equal(h.notifications.filter(([a]) => a === id).length, 1,
        `${id} cap crossing notified from exact count despite collision`)
      assert.ok(h.operational.some(
        ([e]) => e === "workbench-stepup-attempt-marker-collision"), id)
      assert.equal(evidenceReads, 0, "stale evidence never consulted on collision")
      // Ambiguous reserve + stale evidence (old window, high or low):
      // signalled, never a false/masked threshold alert.
      for (const stale of [
        { count: 20, windowStart: new Date(Date.now() - 2 * 3600_000).toISOString(),
          currentCount: 1, currentWindowStart: new Date().toISOString() },
        { count: 3, windowStart: new Date(Date.now() - 2 * 3600_000).toISOString(),
          currentCount: 20, currentWindowStart: new Date().toISOString() },
        { count: 20, windowStart: new Date().toISOString(),
          currentCount: 20,
          currentWindowStart: new Date(Date.now() - 3600_000).toISOString() },
      ]) {
        h.notifications.length = 0; h.operational.length = 0
        const deps: any = { ...h.deps,
          reserve: async () => { throw new Error("response lost") },
          attemptEvidence: async () => stale }
        await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r571p-5b", deps)
        assert.equal(h.notifications.length, 0,
          `${id} stale evidence ${JSON.stringify(stale)} sends no alert`)
        assert.ok(h.operational.some(
          ([e]) => e === "workbench-stepup-reserve-reconcile-failed"),
          `${id} stale evidence signalled`)
      }
    }
  } finally { await h.db.close() }
})

test("R576F-1 boundary cap evidence within grace still notifies, both owners", async () => {
  const h = await stepUpHarness()
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      // Reserve committed at count 20 in last seconds of a window;
      // response lost; evidence read after rollover (window age just
      // over 900s, current window is the next one).
      const evidence = {
        count: 20,
        windowStart: new Date(Date.now() - 905_000).toISOString(),
        currentCount: 1,
        currentWindowStart: new Date(Date.now() - 5_000).toISOString(),
      }
      h.notifications.length = 0; h.operational.length = 0
      const deps: any = { ...h.deps,
        reserve: async () => { throw new Error("response lost") },
        attemptEvidence: async () => evidence }
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r576f-1", deps)
      assert.equal(h.notifications.filter(([a]) => a === id).length, 1,
        `${id} genuine boundary crossing notifies`)
      // Beyond grace: still rejected, no alert.
      const old = { ...evidence,
        windowStart: new Date(Date.now() - 3600_000).toISOString() }
      h.notifications.length = 0; h.operational.length = 0
      const deps2: any = { ...h.deps,
        reserve: async () => { throw new Error("response lost") },
        attemptEvidence: async () => old }
      await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r576f-1b", deps2)
      assert.equal(h.notifications.length, 0, `${id} old evidence no alert`)
      assert.ok(h.operational.some(
        ([e]) => e === "workbench-stepup-reserve-reconcile-failed"), id)
    }
  } finally { await h.db.close() }
})

test("R576F-3 covered/in-flight snapshot order cannot duplicate-send, both directions", async () => {
  for (const [reached, other] of [
    ["usr-owner1@example.test", "usr-owner2@example.test"],
    ["usr-owner2@example.test", "usr-owner1@example.test"],
  ]) {
    // Recipient row is pending, transitions to sent between the two
    // snapshot reads (whichever runs first observes pending, then
    // the transition lands).
    let status = "pending"
    const read = (want: string) => async () => {
      const seen = status === want ? [reached] : []
      status = "sent"
      return seen
    }
    const sentTo: string[] = []
    const result = await recoverOwnerObligationFlow({
      listOwnerEmails: async () => [reached, other],
      coveredRecipients: read("sent"),
      inFlightRecipients: read("pending"),
      sendToRecipient: async (to: string) => { sentTo.push(to); return { sent: true } },
    })
    assert.deepEqual(sentTo, [other],
      `${reached} not duplicate-sent after pending->sent transition`)
    assert.equal(result.complete, true)
  }
})

test("R585-1 boundary grace requires successor/null current window, both owners", async () => {
  const h = await stepUpHarness()
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      const windowStart = Date.now() - 905_000
      const base = {
        count: 20,
        windowStart: new Date(windowStart).toISOString(),
        currentCount: 1,
      }
      const rejected: any[] = [
        // Overlapping current window (1ms after marker start):
        // not a rollover successor.
        { ...base, currentWindowStart: new Date(windowStart + 1).toISOString() },
        // Future-dated current window beyond clock skew.
        { ...base, currentWindowStart: new Date(Date.now() + 3600_000).toISOString() },
        // Undefined current window: shape-invalid in grace.
        { ...base, currentWindowStart: undefined },
      ]
      for (const evidence of rejected) {
        h.notifications.length = 0; h.operational.length = 0
        const deps: any = { ...h.deps,
          reserve: async () => { throw new Error("response lost") },
          attemptEvidence: async () => evidence }
        await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r585-1", deps)
        assert.equal(h.notifications.length, 0,
          `${id} non-successor evidence ${JSON.stringify(evidence)} no alert`)
        assert.ok(h.operational.some(
          ([e]) => e === "workbench-stepup-reserve-reconcile-failed"),
          `${id} non-successor evidence signalled`)
      }
      // Null current (no live successor row yet) within grace and
      // genuine successor both still notify.
      for (const [currentWindowStart, currentCount] of [
        [null, null],
        [new Date(windowStart + 900_000).toISOString(), 1],
      ] as const) {
        h.notifications.length = 0; h.operational.length = 0
        const deps: any = { ...h.deps,
          reserve: async () => { throw new Error("response lost") },
          attemptEvidence: async () => ({ ...base, currentWindowStart, currentCount }) }
        await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r585-1b", deps)
        assert.equal(h.notifications.filter(([a]) => a === id).length, 1,
          `${id} genuine boundary evidence current=${currentWindowStart} notifies`)
      }
    }
  } finally { await h.db.close() }
})

test("R581-1133 parser invalid-vs-null + currentCount pairing, both owners", async () => {
  const h = await stepUpHarness()
  try {
    for (const id of ["USR-owner1", "USR-owner2"]) {
      const windowStart = Date.now() - 905_000
      const marker = { count: 20,
        window_start: new Date(windowStart).toISOString() }
      const successor = new Date(windowStart + 900_000).toISOString()
      const rejectedRows: any[] = [
        { ...marker, current_count: null, current_window_start: undefined },
        { ...marker, current_count: null, current_window_start: "" },
        { ...marker, current_count: null, current_window_start: 42 },
        { ...marker, current_count: 20, current_window_start: null },
        { ...marker, current_count: -1, current_window_start: successor },
        { ...marker, current_count: 1.5, current_window_start: successor },
        { ...marker, current_count: "1", current_window_start: successor },
        { ...marker, current_count: undefined, current_window_start: successor },
      ]
      for (const row of rejectedRows) {
        h.notifications.length = 0; h.operational.length = 0
        const deps: any = { ...h.deps,
          reserve: async () => { throw new Error("response lost") },
          attemptEvidence: async () => parseAttemptEvidenceRow(row) }
        await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r581-1133", deps)
        assert.equal(h.notifications.length, 0,
          `${id} malformed evidence row ${JSON.stringify(row)} no alert`)
        assert.ok(h.operational.some(
          ([e]) => e === "workbench-stepup-reserve-reconcile-failed"), id)
      }
      for (const row of [
        { ...marker, current_count: null, current_window_start: null },
        { ...marker, current_count: 1, current_window_start: successor },
        // R581-1146-1: post-release 0 and transient concurrent-
        // reserve counts above cap are genuine successor shapes;
        // the marker count=20 is the alert authority, currentCount
        // is pairing sanity only (integer >= 0).
        { ...marker, current_count: 0, current_window_start: successor },
        { ...marker, current_count: 21, current_window_start: successor },
        { ...marker, current_count: 999, current_window_start: successor },
      ]) {
        h.notifications.length = 0; h.operational.length = 0
        const deps: any = { ...h.deps,
          reserve: async () => { throw new Error("response lost") },
          attemptEvidence: async () => parseAttemptEvidenceRow(row) }
        await verifyStepUpFlow(h.actor(id), "wrong-password", "ctx:r581-1133b", deps)
        assert.equal(h.notifications.filter(([a]) => a === id).length, 1,
          `${id} genuine evidence ${JSON.stringify(row)} notifies`)
      }
    }
  } finally { await h.db.close() }
})

test("R581-1130-3 shared owner mailbox cannot falsely complete, both directions", async () => {
  for (const owners of [
    ["shared@example.test", "SHARED@example.test"],
    ["SHARED@example.test", "shared@example.test"],
  ]) {
    let obligation = false
    const delivery = await notifyOwnersAndTargetFlow({
      listOwnerEmails: async () => owners,
      sendToRecipient: async () => ({ sent: true }),
      persistIncompleteObligation: async () => { obligation = true; return true },
      completeIncompleteObligation: async () => true,
    }, null)
    assert.equal(delivery.incomplete, true,
      "duplicate distinct owner rows flagged incomplete, not deduped silently")
    assert.equal(obligation, true, "durable obligation persisted")
    const recovery = await recoverOwnerObligationFlow({
      listOwnerEmails: async () => owners,
      coveredRecipients: async () => ["shared@example.test"],
      inFlightRecipients: async () => [],
      sendToRecipient: async () => ({ sent: true }),
    })
    assert.equal(recovery.complete, false,
      "one shared-address send cannot complete for two owner identities")
  }
})
