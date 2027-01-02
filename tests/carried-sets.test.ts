import assert from "node:assert/strict"
import test from "node:test"
import {
  canonicalWindowStart, notifyOwnersAndTargetFlow, rateLimited,
  sanitizeDisplayName, normalizeRetryLimit,
} from "../lib/auth-flow.ts"
import { evaluateAuthSchema } from "../lib/auth-schema.ts"
// @ts-expect-error plain JS mirror
import { evaluateAuthSchema as evaluateScripts } from "../scripts/migration-lib.mjs"
import { sendEmail } from "../lib/email-core.ts"

const owners = ["owner1@example.test", "owner2@example.test"]

test("R551L-4 canonicalWindowStart rejects out-of-domain calendar dates", () => {
  assert.throws(() => canonicalWindowStart("2027-02-30T00:00:00Z"))
  assert.throws(() => canonicalWindowStart("2027-13-01T00:00:00Z"))
  assert.throws(() => canonicalWindowStart("2027-01-02T25:00:00Z"))
  assert.equal(canonicalWindowStart("2027-01-02T00:00:00.000Z"),
    "2027-01-02T00:00:00.000Z")
})

test("R551L-1/M-3 healed retry clears stale incomplete; throwing sleep does not escape", async () => {
  for (const order of [owners, [...owners].reverse()]) {
    let calls = 0, obligations = 0
    const result = await notifyOwnersAndTargetFlow({
      listOwnerEmails: async () => {
        calls += 1
        if (calls === 1) return ["not-an-email"]
        return order
      },
      sendToRecipient: async () => ({ sent: true }),
      persistIncompleteObligation: async () => { obligations += 1; return true },
      sleep: async () => { throw new Error("sleep boom") },
    }, null)
    assert.equal(result.sent, 2)
    assert.equal(result.incomplete, undefined)
    assert.equal(obligations, 0)
  }
})

test("R560M-1 governance recipients beyond cap-2 flag incomplete + obligation", async () => {
  let obligations = 0
  const result = await notifyOwnersAndTargetFlow({
    listOwnerEmails: async () => [...owners, "owner3@example.test"],
    sendToRecipient: async () => ({ sent: true }),
    persistIncompleteObligation: async () => { obligations += 1; return true },
    sleep: async () => {},
  }, null)
  assert.equal(result.incomplete, true)
  assert.equal(obligations, 1)
})

test("R551L-3 obligation persistence is retried boundedly", async () => {
  let attempts = 0
  const result = await notifyOwnersAndTargetFlow({
    listOwnerEmails: async () => { throw new Error("db down") },
    sendToRecipient: async () => ({ sent: true }),
    fallbackEmails: [owners[0]],
    persistIncompleteObligation: async () => {
      attempts += 1
      if (attempts < 3) throw new Error("transient")
      return true
    },
    sleep: async () => {},
  }, owners[1])
  assert.equal(attempts, 3)
  assert.equal(result.incomplete, true)
})

test("R571O-1 send failure after owner query persists recoverable obligation", async () => {
  for (const failing of owners) {
    let obligations = 0
    const result = await notifyOwnersAndTargetFlow({
      listOwnerEmails: async () => owners,
      sendToRecipient: async (to) => {
        if (to === failing) throw new Error("pre-insert throw")
        return { sent: true }
      },
      persistIncompleteObligation: async () => { obligations += 1; return true },
      completeIncompleteObligation: async () => true,
      sleep: async () => {},
    }, null)
    assert.equal(result.sent, 1)
    assert.equal(result.incomplete, true)
    assert.equal(obligations, 1)
  }
})

test("R571O-4 retry limit normalisation never starves worker", () => {
  assert.equal(normalizeRetryLimit(Number.NaN), 20)
  assert.equal(normalizeRetryLimit(2.9), 2)
  assert.equal(normalizeRetryLimit(0), 1)
  assert.equal(normalizeRetryLimit(10_000), 50)
  assert.equal(normalizeRetryLimit("20"), 20)
})

test("R571V-1 rateLimited validates seam and fails closed on bad bounds", () => {
  assert.equal(rateLimited("v1-nan", Number.NaN, 60_000, 1000), true)
  assert.equal(rateLimited("v1-window", 5, Number.NaN, 1000), true)
  assert.equal(rateLimited("v1-now", 5, 60_000, Number.NaN), true)
})

test("R571V-2 display name strips bidi/zero-width and never splits surrogates", () => {
  const cleaned = sanitizeDisplayName("A\u202eB\u200bC\u2066D")
  assert.equal(cleaned.includes("\u202e"), false)
  assert.equal(cleaned.includes("\u200b"), false)
  const long = sanitizeDisplayName("x".repeat(119) + "\u{1F600}y")
  assert.equal(/[\uD800-\uDBFF]$/.test(long), false)
})

test("R571W-1 schema verdict fails closed on NaN/fractional applied version", () => {
  for (const evaluate of [evaluateAuthSchema, evaluateScripts]) {
    assert.equal(evaluate({ appliedVersion: Number.NaN, missingObjects: [] }).ok, false)
    assert.equal(evaluate({ appliedVersion: 8.5, missingObjects: [] }).ok, false)
    assert.equal(evaluate({ appliedVersion: "8", missingObjects: [] }).ok, false)
  }
})

test("R571W-3 email deps validated: bad timeout/fetch/sleep never throw or fake-send", async () => {
  process.env.RESEND_API_KEY = "test-key"
  process.env.WORKBENCH_EMAIL_FROM = "from@example.test"
  let calls = 0
  const ok = await sendEmail("otp", "u@example.test", "s", "b", {
    timeoutMs: Number.NaN,
    sleep: async () => { throw new Error("sleep boom") },
    fetchFn: async () => {
      calls += 1
      if (calls === 1) return new Response("err", { status: 500 })
      return new Response("{}", { status: 200 })
    },
  })
  assert.equal(ok.sent, true)
  const bad = await sendEmail("otp", "u@example.test", "s", "b", {
    // @ts-expect-error hostile dep
    fetchFn: "not-a-function",
  })
  assert.equal(bad.sent, false)
})

import { classifyRecipients, recoverOwnerObligationFlow, safeIsoTimestamp, verifyStepUpFlow } from "../lib/auth-flow.ts"
import { readFileSync } from "node:fs"

test("R551L-2 throwing onFailure seam never escapes notify flow", async () => {
  const result = await notifyOwnersAndTargetFlow({
    listOwnerEmails: async () => { throw new Error("db down") },
    sendToRecipient: async () => ({ sent: true }),
    fallbackEmails: owners,
    persistIncompleteObligation: async () => true,
    completeIncompleteObligation: async () => true,
    onFailure: () => { throw new Error("signal boom") },
    sleep: async () => {},
  }, "not-an-email")
  assert.equal(result.sent, 2)
  assert.equal(result.incomplete, true)
})

test("R560M-2 recipient classification is bounded and non-array safe", async () => {
  const huge = Array.from({ length: 5000 }, (_, i) => `u${i}@example.test`)
  const classified = classifyRecipients(huge)
  assert.ok(classified.recipients.length <= 1000)
  assert.ok(classified.malformed >= 4000)
  const result = await notifyOwnersAndTargetFlow({
    // @ts-expect-error hostile seam shape
    listOwnerEmails: async () => "owner1@example.test",
    sendToRecipient: async () => ({ sent: true }),
    fallbackEmails: owners,
    persistIncompleteObligation: async () => true,
    sleep: async () => {},
  }, null)
  assert.equal(result.incomplete, true)
  assert.equal(result.sent, 2)
})

test("R560M-4 obligation seams must return exact true", async () => {
  let persistAttempts = 0, completeAttempts = 0
  const result = await notifyOwnersAndTargetFlow({
    listOwnerEmails: async () => [owners[0], "bad"],
    sendToRecipient: async () => ({ sent: true }),
    // @ts-expect-error hostile truthy non-boolean
    persistIncompleteObligation: async () => { persistAttempts += 1; return 1 },
    // @ts-expect-error hostile truthy non-boolean
    completeIncompleteObligation: async () => { completeAttempts += 1; return "yes" },
    sleep: async () => {},
  }, null)
  assert.equal(persistAttempts, 3)
  assert.equal(completeAttempts, 0)
  assert.equal(result.incomplete, true)
})

const stepDeps = (over: Record<string, unknown> = {}) => ({
  reserve: async () => ({ count: 1, windowStart: new Date().toISOString() }),
  release: async () => true,
  passwordHash: async () => "hash",
  comparePassword: async () => true,
  audit: async () => {},
  notifyThreshold: async () => ({ recipients: 2, sent: 2 }),
  reserveFault: async () => ({ count: 1, windowStart: new Date().toISOString() }),
  attemptEvidence: async () => null,
  dummyHash: "dummy",
  ...over,
})
const actor = { id: "owner1", role: "OWNER", status: "Active" }

test("R566N-1 future reserve window fails closed without compare", async () => {
  let compared = 0
  const result = await verifyStepUpFlow(actor, "password-123", "ctx", stepDeps({
    reserve: async () => ({ count: 1, windowStart: new Date(Date.now() + 3600_000).toISOString() }),
    comparePassword: async () => { compared += 1; return true },
  }) as never)
  assert.equal(result.ok, false)
  assert.equal(compared, 0)
})

test("R566N-2 fault budget window must match reservation window", async () => {
  const windowStart = new Date().toISOString()
  let released = 0
  const result = await verifyStepUpFlow(actor, "password-123", "ctx", stepDeps({
    reserve: async () => ({ count: 20, windowStart }),
    comparePassword: async () => { throw new Error("bcrypt down") },
    reserveFault: async () => ({ count: 1, windowStart: new Date(Date.now() - 3600_000).toISOString() }),
    release: async () => { released += 1; return true },
  }) as never)
  assert.equal(result.ok, false)
  assert.equal(released, 0)
})

test("R566N-4 compare result must be exact true and hash non-empty", async () => {
  for (const over of [
    { comparePassword: async () => "yes" },
    { passwordHash: async () => "", comparePassword: async () => true },
  ]) {
    const result = await verifyStepUpFlow(actor, "password-123", "ctx", stepDeps(over) as never)
    assert.equal(result.ok, false)
  }
})

test("R571O-2 recovery with >2 owners is never complete", async () => {
  const result = await recoverOwnerObligationFlow({
    listOwnerEmails: async () => [...owners, "owner3@example.test"],
    coveredRecipients: async () => [...owners, "owner3@example.test"],
    sendToRecipient: async () => ({ sent: true }),
  })
  assert.equal(result.complete, false)
})

test("R571O-3 hung owner query is bounded by deadline seam", async () => {
  const started = Date.now()
  const result = await notifyOwnersAndTargetFlow({
    listOwnerEmails: () => new Promise(() => {}),
    sendToRecipient: async () => ({ sent: true }),
    fallbackEmails: owners,
    persistIncompleteObligation: async () => true,
    sleep: async () => {},
    timeoutMs: 20,
  }, null)
  assert.ok(Date.now() - started < 2000)
  assert.equal(result.incomplete, true)
  assert.equal(result.sent, 2)
})

test("R571U-2/U-3 signup notify persists durable obligation on query failure/breach", () => {
  const server = readFileSync(new URL("../lib/auth-server.ts", import.meta.url), "utf8")
  assert.match(server, /persistSignupNotifyObligation/)
  // WB110: obligation recipient handling lives in the entrypoints.
  assert.match(readFileSync(
    new URL("../lib/outbox-entrypoints.ts", import.meta.url), "utf8"),
    /OWNER_OBLIGATION_RECIPIENT/)
})

test("R571V-3 reset send throw kills minted token, generic return", () => {
  const server = readFileSync(new URL("../lib/auth-server.ts", import.meta.url), "utf8")
  const section = server.slice(server.indexOf("export async function requestPasswordReset"))
  assert.match(section, /catch/)
  assert.match(section, /used_at = NOW\(\)/)
})

test("R571W-2 invalid timestamps never throw post-commit", () => {
  assert.equal(safeIsoTimestamp("not-a-date"), null)
  assert.equal(safeIsoTimestamp(null), null)
  assert.equal(safeIsoTimestamp("2027-01-02T00:00:00.000Z"), "2027-01-02T00:00:00.000Z")
  const server = readFileSync(new URL("../lib/auth-server.ts", import.meta.url), "utf8")
  assert.equal(server.includes("new Date(row.not_before).toISOString()"), false)
  assert.equal(server.includes("new Date(last.created_at).toISOString()"), false)
})

test("GPT99 P2 signup non-array owner query persists obligation, never throws", async () => {
  const { notifyOwnerOfSignupFlow } = await import("../lib/auth-flow.ts")
  for (const bad of [{}, null, "owners", 42, undefined]) {
    let persisted = 0, sent = 0
    const result = await notifyOwnerOfSignupFlow({
      queryOwners: async () => bad,
      persistObligation: async () => { persisted += 1; return true },
      sendToOwner: async () => { sent += 1; return { sent: true } },
    })
    assert.equal(result.incomplete, true)
    assert.equal(result.sent, 0)
    assert.equal(persisted, 1)
    assert.equal(sent, 0)
  }
  for (const order of [owners, [...owners].reverse()]) {
    let persisted = 0
    const to: string[] = []
    const result = await notifyOwnerOfSignupFlow({
      queryOwners: async () => order.map((email) => ({ email })),
      persistObligation: async () => { persisted += 1; return true },
      sendToOwner: async (email: string) => { to.push(email); return { sent: true } },
    })
    assert.equal(result.sent, 2)
    assert.equal(result.incomplete, undefined)
    assert.equal(persisted, 0)
    assert.deepEqual([...to].sort(), [...owners].sort())
  }
})

test("GPT99 P2 withDeadline clears timer on early settle, still times out hung seam", async () => {
  const { withDeadline } = await import("../lib/auth-flow.ts")
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout
  const cleared: unknown[] = []
  let nextId = 0
  // @ts-expect-error test double for timer identity
  globalThis.setTimeout = (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
    const id = { timer: ++nextId }
    realSet(fn, ms, ...a)
    return id
  }
  globalThis.clearTimeout = (id: unknown) => { cleared.push(id) }
  try {
    assert.equal(await withDeadline(Promise.resolve("ok"), 10_000), "ok")
    assert.equal(cleared.length, 1)
    await assert.rejects(withDeadline(Promise.reject(new Error("boom")), 10_000), /boom/)
    assert.equal(cleared.length, 2)
  } finally {
    globalThis.setTimeout = realSet
    globalThis.clearTimeout = realClear
  }
  await assert.rejects(
    withDeadline(new Promise(() => {}), 5), /seam deadline exceeded/)
})

test("WB101 fault-budget window must canonically equal reservation window, both owners", async () => {
  const windowStart = new Date().toISOString()
  const mismatched = new Date(Date.parse(windowStart) - 60_000).toISOString()
  for (const id of ["owner1", "owner2"]) {
    let released = 0, notified = 0
    const result = await verifyStepUpFlow({ ...actor, id }, "password-123", "ctx", stepDeps({
      reserve: async () => ({ count: 20, windowStart }),
      comparePassword: async () => { throw new Error("bcrypt down") },
      reserveFault: async () => ({ count: 1, windowStart: mismatched }),
      release: async () => { released += 1; return true },
      notifyThreshold: async () => { notified += 1; return { recipients: 2, sent: 2 } },
    }) as never)
    assert.equal(result.ok, false); assert.equal(released, 0); assert.equal(notified, 1)
  }
  // Equivalent representation of same instant still releases within budget.
  let released = 0
  await verifyStepUpFlow(actor, "password-123", "ctx", stepDeps({
    reserve: async () => ({ count: 1, windowStart }),
    comparePassword: async () => { throw new Error("bcrypt down") },
    reserveFault: async () => ({ count: 1, windowStart: windowStart.replace("Z", "+00:00") }),
    release: async () => { released += 1; return true },
  }) as never)
  assert.equal(released, 1)
})

test("WB101 obligation persist failure is retried, terminal-signalled, never claimed durable", async () => {
  const { notifyOwnerOfSignupFlow } = await import("../lib/auth-flow.ts")
  for (const order of [owners, [...owners].reverse()]) {
    let attempts = 0; const reasons: string[] = []
    const result = await notifyOwnerOfSignupFlow({
      queryOwners: async () => { throw new Error("db down") },
      persistObligation: async () => { attempts += 1; throw new Error("insert down") },
      sendToOwner: async () => ({ sent: true }),
      onFailure: (r: string) => reasons.push(r),
      sleep: async () => {},
    } as never)
    assert.equal(attempts, 3)
    assert.equal(result.incomplete, true)
    assert.equal((result as { obligationPersisted?: boolean }).obligationPersisted, false)
    assert.ok(reasons.includes("obligation-persist-failed-terminal"))
    void order
  }
  // Governance flow: terminal callback fires exactly once after retries.
  let attempts = 0, terminal = 0
  const gov = await notifyOwnersAndTargetFlow({
    listOwnerEmails: async () => { throw new Error("db down") },
    sendToRecipient: async () => ({ sent: true }),
    fallbackEmails: owners,
    persistIncompleteObligation: async () => { attempts += 1; return false },
    onObligationPersistFailure: () => { terminal += 1 },
    sleep: async () => {},
  } as never, null)
  assert.equal(attempts, 3); assert.equal(terminal, 1); assert.equal(gov.incomplete, true)
})

test("WB101 recovery seams are deadline-bounded (hung list/inflight/covered/send)", async () => {
  const hung = () => new Promise<never>(() => {})
  const base = {
    listOwnerEmails: async () => owners,
    coveredRecipients: async () => [],
    inFlightRecipients: async () => [],
    sendToRecipient: async () => ({ sent: true }),
    timeoutMs: 20,
  }
  for (const over of [
    { listOwnerEmails: hung }, { inFlightRecipients: hung },
    { coveredRecipients: hung }, { sendToRecipient: hung },
  ]) {
    const started = Date.now()
    const result = await recoverOwnerObligationFlow({ ...base, ...over } as never)
    assert.ok(Date.now() - started < 2000)
    assert.equal(result.complete, false)
  }
})

test("WB101 audit cursor never emits raw invalid timestamp", async () => {
  const { ownerAuditNextCursor } = await import("../lib/auth-flow.ts")
  const page = Array.from({ length: 51 }, (_, i) => ({
    id: `id-${i}`, created_at: "2027-01-02T00:00:00.000Z" }))
  assert.deepEqual(ownerAuditNextCursor(page, 50),
    { nextCursor: { createdAt: "2027-01-02T00:00:00.000Z", id: "id-49" }, cursorInvalid: false })
  page[49] = { id: "id-49", created_at: "not-a-date" }
  assert.deepEqual(ownerAuditNextCursor(page, 50),
    { nextCursor: null, cursorInvalid: true })
  assert.deepEqual(ownerAuditNextCursor(page.slice(0, 50), 50),
    { nextCursor: null, cursorInvalid: false })
})

test("WB101 reset mail failure kills token with bounded verified retry", async () => {
  const { sendResetMailOrKillFlow } = await import("../lib/auth-flow.ts")
  // Send throws, kill succeeds on 3rd attempt (exact true required).
  let kills = 0; const failures: string[] = []
  let result = await sendResetMailOrKillFlow({
    send: async () => { throw new Error("mail down") },
    killToken: async () => { kills += 1; return kills === 3 },
    onFailure: (r: string) => failures.push(r), sleep: async () => {},
  })
  assert.deepEqual(result, { sent: false, tokenKilled: true })
  assert.equal(kills, 3); assert.equal(failures.length, 0)
  // Kill never verifies: terminal signal, tokenKilled false (never faked).
  kills = 0
  result = await sendResetMailOrKillFlow({
    send: async () => ({ sent: false }),
    killToken: async () => { kills += 1; throw new Error("db down") },
    onFailure: (r: string) => failures.push(r), sleep: async () => {},
  })
  assert.deepEqual(result, { sent: false, tokenKilled: false })
  assert.equal(kills, 3)
  assert.ok(failures.includes("reset-token-kill-failed-terminal"))
  // Successful send never kills.
  kills = 0
  result = await sendResetMailOrKillFlow({
    send: async () => ({ sent: true }),
    killToken: async () => { kills += 1; return true }, sleep: async () => {},
  })
  assert.deepEqual(result, { sent: true, tokenKilled: false }); assert.equal(kills, 0)
})

test("WB102 obligation fallback persists when primary insert terminally fails", async () => {
  const { notifyOwnerOfSignupFlow } = await import("../lib/auth-flow.ts")
  let primary = 0, fallback = 0; const reasons: string[] = []
  const result = await notifyOwnerOfSignupFlow({
    queryOwners: async () => { throw new Error("db down") },
    persistObligation: async () => { primary += 1; throw new Error("event insert down") },
    persistFallbackObligation: async () => { fallback += 1; return fallback === 2 },
    sendToOwner: async () => ({ sent: true }),
    onFailure: (r: string) => reasons.push(r), sleep: async () => {},
  } as never)
  assert.equal(primary, 3); assert.equal(fallback, 2)
  assert.equal((result as { obligationPersisted?: boolean }).obligationPersisted, true)
  assert.equal((result as { obligationFallbackUsed?: boolean }).obligationFallbackUsed, true)
  assert.ok(!reasons.includes("obligation-persist-failed-terminal"))
  // Governance flow same fallback contract.
  let govFallback = 0, terminal = 0
  const gov = await notifyOwnersAndTargetFlow({
    listOwnerEmails: async () => { throw new Error("db down") },
    sendToRecipient: async () => ({ sent: true }), fallbackEmails: owners,
    persistIncompleteObligation: async () => false,
    persistFallbackObligation: async () => { govFallback += 1; return true },
    onObligationPersistFailure: () => { terminal += 1 }, sleep: async () => {},
  } as never, null)
  assert.equal(govFallback, 1); assert.equal(terminal, 0); assert.equal(gov.incomplete, true)
})

test("WB102 reset kill verifies already-dead and falls back to broader kill", async () => {
  const { sendResetMailOrKillFlow } = await import("../lib/auth-flow.ts")
  // Kill returns false because token already used/expired: verified dead.
  let result = await sendResetMailOrKillFlow({
    send: async () => ({ sent: false }), killToken: async () => false,
    verifyTokenDead: async () => true, sleep: async () => {},
  } as never)
  assert.deepEqual(result, { sent: false, tokenKilled: true })
  // Exact kill fails, broader user-scoped kill lands.
  let broad = 0
  result = await sendResetMailOrKillFlow({
    send: async () => { throw new Error("mail down") },
    killToken: async () => { throw new Error("row locked") },
    verifyTokenDead: async () => false,
    killTokenFallback: async () => { broad += 1; return broad === 2 },
    sleep: async () => {},
  } as never)
  assert.deepEqual(result, { sent: false, tokenKilled: true }); assert.equal(broad, 2)
})

test("WB102 recovery aborts timed-out seam and reconciles late coverage", async () => {
  let aborted = false, coveredCalls = 0
  const result = await recoverOwnerObligationFlow({
    listOwnerEmails: async () => [owners[0]],
    inFlightRecipients: async () => [],
    coveredRecipients: async () => { coveredCalls += 1; return coveredCalls > 1 ? [owners[0]] : [] },
    sendToRecipient: (_to: string, signal?: AbortSignal) => new Promise((_res, rej) => {
      signal?.addEventListener("abort", () => { aborted = true; rej(new Error("aborted")) })
    }),
    timeoutMs: 20,
  } as never)
  assert.equal(aborted, true)
  assert.deepEqual(result, { complete: true, recovered: 1 })
})

test("WB103 governance fallback obligation releases and recovers without duplicate, both orders", async () => {
  const flow = await import("../lib/auth-flow.ts") as any
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  try {
    await db.exec(`CREATE TABLE workbench_notification_outbox (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, recipient TEXT NOT NULL,
      subject TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', attempts INT NOT NULL DEFAULT 0,
      last_reason TEXT, sent_at TIMESTAMPTZ, event_id TEXT,
      claim_token TEXT, claimed_at TIMESTAMPTZ,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    for (const order of [owners, [...owners].reverse()]) {
      await db.query("DELETE FROM workbench_notification_outbox")
      const delivery = await flow.notifyOwnersAndTargetFlow({
        listOwnerEmails: async () => { throw new Error("owner query down") },
        fallbackEmails: [order[0]],
        persistIncompleteObligation: async () => false,
        persistFallbackObligation: async (eventId: string) => {
          const r = await db.query(flow.NOTIFICATION_OWNER_OBLIGATION_FALLBACK_INSERT_SQL,
            [eventId, "s", "b"])
          return r.rows.length === 1
        },
        completeIncompleteObligation: async (eventId: string) => {
          const r = await db.query(flow.NOTIFICATION_OWNER_OBLIGATION_RELEASE_SQL, [eventId])
          return r.rows.length === 1
        },
        sendToRecipient: async (to: string, eventId: string) => {
          await db.query(flow.NOTIFICATION_OUTBOX_INSERT_SQL,
            [flow.outboxRowIdForEventRecipient(eventId, to), "owner-change", to, "s", "b", eventId])
          await db.query("UPDATE workbench_notification_outbox SET status='sent' WHERE recipient=$1", [to])
          return { sent: true }
        },
        sleep: async () => {},
      }, null)
      const obligation = (await db.query(
        "SELECT event_id, next_attempt_at<=NOW() AS due FROM workbench_notification_outbox WHERE id=$1",
        [delivery.eventId])).rows[0] as any
      assert.equal(obligation.due, true, "fallback obligation released by stable identity")
      // Recovery claim assigns the stable row identity as event id.
      await db.query("UPDATE workbench_notification_outbox SET claim_token='c1' WHERE id=$1", [delivery.eventId])
      const assigned = await db.query(flow.NOTIFICATION_OWNER_OBLIGATION_ASSIGN_EVENT_SQL,
        [delivery.eventId, "c1", delivery.eventId])
      assert.equal(assigned.rows.length, 1)
      const recoveredTo: string[] = []
      const recovery = await flow.recoverOwnerObligationFlow({
        listOwnerEmails: async () => order,
        coveredRecipients: async () => (await db.query(
          flow.NOTIFICATION_OWNER_COVERED_SQL, [delivery.eventId])).rows.map((x: any) => x.recipient),
        inFlightRecipients: async () => (await db.query(
          flow.NOTIFICATION_OWNER_INFLIGHT_SQL, [delivery.eventId])).rows.map((x: any) => x.recipient),
        sendToRecipient: async (to: string) => { recoveredTo.push(to); return { sent: true } },
      })
      assert.deepEqual(recoveredTo, [order[1]], "covered owner not resent")
      assert.deepEqual(recovery, { complete: true, recovered: 1 })
    }
  } finally { await db.close() }
})

test("WB103 obligation retries are idempotent under lost response; signup id stable", async () => {
  const flow = await import("../lib/auth-flow.ts") as any
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  try {
    await db.exec(`CREATE TABLE workbench_notification_outbox (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, recipient TEXT NOT NULL,
      subject TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', attempts INT NOT NULL DEFAULT 0,
      event_id TEXT, claim_token TEXT,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    const eventId = crypto.randomUUID()
    // Commit with lost response, then retry: one row, both report success.
    for (let i = 0; i < 2; i++) {
      const r = await db.query(flow.NOTIFICATION_OWNER_OBLIGATION_INSERT_SQL,
        [eventId, "s", "b", eventId])
      assert.equal(r.rows.length, 1)
    }
    const fb = await db.query(flow.NOTIFICATION_OWNER_OBLIGATION_FALLBACK_INSERT_SQL,
      [eventId, "s", "b"])
    assert.equal(fb.rows.length, 1, "fallback retry against landed primary is idempotent")
    assert.equal(((await db.query(
      "SELECT count(*)::int AS n FROM workbench_notification_outbox")).rows[0] as any).n, 1)
    // Deterministic event+recipient outbox row: late duplicate insert is a no-op.
    const rowId = flow.outboxRowIdForEventRecipient(eventId, owners[0].toUpperCase())
    assert.equal(rowId, flow.outboxRowIdForEventRecipient(eventId, owners[0]))
    assert.notEqual(rowId, flow.outboxRowIdForEventRecipient(eventId, owners[1]))
    await db.query(flow.NOTIFICATION_OUTBOX_INSERT_SQL,
      [rowId, "owner-change", owners[0], "s", "b", eventId])
    const dup = await db.query(flow.NOTIFICATION_OUTBOX_INSERT_SQL,
      [rowId, "owner-change", owners[0], "s", "b", eventId])
    assert.equal(dup.rows.length, 0)
  } finally { await db.close() }
  const seen: unknown[] = []
  await flow.notifyOwnerOfSignupFlow({
    queryOwners: async () => { throw new Error("db down") },
    persistObligation: async (id: unknown) => { seen.push(id); throw new Error("lost") },
    persistFallbackObligation: async (id: unknown) => { seen.push(id); return true },
    sendToOwner: async () => ({ sent: true }), sleep: async () => {},
  })
  assert.ok(seen.length >= 2)
  assert.equal(new Set(seen).size, 1, "same stable obligation id across retries")
  assert.equal(flow.isCanonicalEventId(seen[0]), true)
})

test("WB103 production email honours external AbortSignal; late row fences duplicate", async () => {
  process.env.RESEND_API_KEY = "test-key"; process.env.WORKBENCH_EMAIL_FROM = "a@example.test"
  const controller = new AbortController()
  let fetchAborted = false
  const pending = sendEmail("owner-change", owners[0], "s", "b", {
    signal: controller.signal,
    fetchFn: ((_url: string, init: any) => new Promise((_res, rej) => {
      init.signal.addEventListener("abort", () => {
        fetchAborted = true
        const e = new Error("aborted"); e.name = "AbortError"; rej(e)
      })
    })) as never,
    sleep: async () => {},
  } as never)
  controller.abort()
  const result = await pending
  assert.equal(result.sent, false); assert.equal(fetchAborted, true)
  const { readFileSync } = await import("node:fs")
  // WB110: sendViaOutbox entrypoint moved to outbox-entrypoints.
  const server = readFileSync(
    new URL("../lib/outbox-entrypoints.ts", import.meta.url), "utf8")
  assert.match(server, /sendToRecipient: \(to, signal\)/)
  assert.match(server, /signal\?: AbortSignal/)
  // Late landing after reconcile: next recovery sees in-flight, sends nothing.
  let landed = false, sends = 0
  const first = await recoverOwnerObligationFlow({
    listOwnerEmails: async () => [owners[0]],
    coveredRecipients: async () => [],
    inFlightRecipients: async () => landed ? [owners[0]] : [],
    sendToRecipient: async () => { sends += 1; await new Promise((r) => setTimeout(r, 60)); landed = true; return { sent: true } },
    timeoutMs: 15,
  } as never)
  assert.equal(first.complete, false)
  await new Promise((r) => setTimeout(r, 80))
  const second = await recoverOwnerObligationFlow({
    listOwnerEmails: async () => [owners[0]],
    coveredRecipients: async () => [],
    inFlightRecipients: async () => landed ? [owners[0]] : [],
    sendToRecipient: async () => { sends += 1; return { sent: true } },
  } as never)
  assert.equal(second.complete, false); assert.equal(sends, 1, "no duplicate after late landing")
})

test("WB103 reset fallback kill preserves newer token", async () => {
  const flow = await import("../lib/auth-flow.ts") as any
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  try {
    await db.exec(`CREATE TABLE workbench_password_resets (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purpose TEXT NOT NULL,
      used_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      issuance_seq BIGINT GENERATED ALWAYS AS IDENTITY)`)
    await db.query(`INSERT INTO workbench_password_resets
      (id,user_id,purpose,used_at,created_at,expires_at) VALUES
      ('old','u1','FORGOT_PASSWORD',NULL,NOW()-interval '2 hours',NOW()-interval '105 minutes'),
      ('failed','u1','FORGOT_PASSWORD',NULL,NOW()-interval '1 hour',NOW()-interval '45 minutes'),
      ('newer','u1','FORGOT_PASSWORD',NULL,NOW(),NOW()+interval '15 minutes'),
      ('forced','u1','FORCED_FIRST_LOGIN',NULL,NOW()-interval '3 hours',NOW()-interval '165 minutes')`)
    const killed = await db.query(flow.RESET_KILL_FALLBACK_SQL, ["u1", "failed"])
    assert.ok(killed.rows.length >= 1)
    const rows = (await db.query(
      "SELECT id, used_at IS NOT NULL AS dead FROM workbench_password_resets ORDER BY id")).rows as any[]
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.id, r.dead])),
      { failed: true, forced: false, newer: false, old: true })
  } finally { await db.close() }
})

test("WB104 provider idempotency key identical initial and retry, bounded digest", async () => {
  const flow = await import("../lib/auth-flow.ts") as any
  assert.equal(typeof flow.providerIdempotencyKeyForOutboxRow, "function")
  process.env.RESEND_API_KEY = "test-key"; process.env.WORKBENCH_EMAIL_FROM = "w@example.test"
  const eventId = crypto.randomUUID()
  const longRecipient = `${"a".repeat(180)}+tag@${"sub.".repeat(20)}example.test`
  const rowId = flow.outboxRowIdForEventRecipient(eventId, longRecipient)
  assert.ok(rowId.length > 128)
  const initialKey = flow.providerIdempotencyKeyForOutboxRow(rowId)
  const retryKey = flow.providerIdempotencyKeyForOutboxRow(rowId)
  assert.equal(initialKey, retryKey)
  assert.match(initialKey, /^[A-Za-z0-9_-]{1,128}$/)
  // Collision-resistant, not lossy sanitisation: ids differing only
  // in punctuation that '-' replacement would erase must differ.
  assert.notEqual(flow.providerIdempotencyKeyForOutboxRow("evt:a@b.test"),
    flow.providerIdempotencyKeyForOutboxRow("evt-a-b-test"))
  assert.notEqual(flow.providerIdempotencyKeyForOutboxRow(rowId),
    flow.providerIdempotencyKeyForOutboxRow(
      flow.outboxRowIdForEventRecipient(eventId, owners[1])))
  // Behavioural: exact same valid header reaches provider on the
  // initial attempt and on the retry-worker attempt.
  const headers: any[] = []
  const fetchFn = async (_url: string, init: any) => {
    headers.push(init.headers); return { ok: true, status: 200 }
  }
  for (const key of [initialKey, retryKey]) {
    const r = await sendEmail("owner-change", owners[0], "s", "b",
      { idempotencyKey: key, fetchFn: fetchFn as never, sleep: async () => {} })
    assert.equal(r.sent, true)
  }
  assert.equal(headers.length, 2)
  assert.equal(headers[0]["Idempotency-Key"], initialKey)
  assert.equal(headers[1]["Idempotency-Key"], initialKey)
  // Both production paths must use the central derivation.
  const { readFileSync } = await import("node:fs")
  const server = readFileSync(new URL("../lib/outbox-entrypoints.ts", import.meta.url), "utf8")
  // WB109/WB110: both production paths derive centrally inside the
  // shared flows (proven end to end in the WB109/WB110 tests).
  assert.match(server, /sendViaOutboxFlow\(/)
  assert.match(server, /retryOutboxRowFlow\(/)
  assert.doesNotMatch(server, /id\.replace\(\/\[\^A-Za-z0-9_-\]/)
  assert.doesNotMatch(server, /idempotencyKey: row\.id/)
})

test("WB107/WB108 reset fallback issuance order at identical timestamps", async () => {
  const flow = await import("../lib/auth-flow.ts") as any
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  try {
    await db.exec(`CREATE TABLE workbench_password_resets (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purpose TEXT NOT NULL,
      used_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      issuance_seq BIGINT GENERATED ALWAYS AS IDENTITY)`)
    // WB108: issuance_seq (insertion order here) is the durable
    // discriminator. Rows inserted before 'failed' are older and
    // killed even at identical created+expires; rows inserted after
    // are newer and preserved. Insert failed first among equals is
    // NOT the order below: same-earlier/same-equal precede it via
    // explicit seq values in the INSERT column list.
    // Insertion order = issuance_seq order: older/same-earlier/
    // same-equal issued before failed; same-later/newer after it.
    await db.query(`INSERT INTO workbench_password_resets
      (id,user_id,purpose,used_at,created_at,expires_at) VALUES
      ('older','u1','FORGOT_PASSWORD',NULL,'2027-01-01T23:00:00Z','2027-01-01T23:15:00Z'),
      ('same-earlier','u1','FORGOT_PASSWORD',NULL,'2027-01-02T00:00:00Z','2027-01-02T00:14:00Z'),
      ('same-equal','u1','FORGOT_PASSWORD',NULL,'2027-01-02T00:00:00Z','2027-01-02T00:15:00Z'),
      ('failed','u1','FORGOT_PASSWORD',NULL,'2027-01-02T00:00:00Z','2027-01-02T00:15:00Z'),
      ('same-later','u1','FORGOT_PASSWORD',NULL,'2027-01-02T00:00:00Z','2027-01-02T00:16:00Z'),
      ('newer','u1','FORGOT_PASSWORD',NULL,'2027-01-02T01:00:00Z','2027-01-02T01:15:00Z'),
      ('forced','u1','FORCED_FIRST_LOGIN',NULL,'2027-01-02T00:00:00Z','2027-01-02T00:14:00Z'),
      ('other-user','u2','FORGOT_PASSWORD',NULL,'2027-01-02T00:00:00Z','2027-01-02T00:14:00Z')`)
    await db.query(flow.RESET_KILL_FALLBACK_SQL, ["u1", "failed"])
    const rows = (await db.query(
      "SELECT id, used_at IS NOT NULL AS dead FROM workbench_password_resets ORDER BY id")).rows as any[]
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.id, r.dead])), {
      failed: true, forced: false, newer: false, older: true,
      "other-user": false, "same-earlier": true, "same-equal": true,
      "same-later": false,
    })
  } finally { await db.close() }
})

test("WB107 existing outbox row sent/pending/failed/dead semantics", async () => {
  const flow = await import("../lib/auth-flow.ts") as any
  assert.equal(typeof flow.resolveExistingOutboxRowFlow, "function")
  const expected = { kind: "owner-change", recipient: "Owner@Example.test", eventId: "evt-1" }
  const row = (status: unknown, attempts: unknown, over: any = {}) => ({
    status, attempts, kind: "owner-change",
    recipient: "owner@example.test", event_id: "evt-1", ...over,
  })
  const run = (existing: any, resurrect = true) => {
    let resurrects = 0
    return flow.resolveExistingOutboxRowFlow({
      expected,
      readExisting: async () => existing,
      resurrectDead: async () => { resurrects += 1; return resurrect },
    }).then((r: any) => ({ ...r, resurrects }))
  }
  // Already sent: complete, no duplicate send, no resurrect.
  assert.deepEqual(await run([row("sent", 1)]),
    { action: "sent", reason: "outbox-row-exists-sent", resurrects: 0 })
  // Pending/failed under cap: retry worker governs, incomplete.
  for (const [status, attempts] of [["pending", 0], ["failed", 4]] as const)
    assert.deepEqual(await run([row(status, attempts)]),
      { action: "inflight", reason: "outbox-row-exists-inflight", resurrects: 0 })
  // Dead (or failed at cap): resurrect once and resend with same
  // provider idempotency key; losing the resurrect race = inflight.
  for (const [status, attempts] of [["dead", 5], ["failed", 5]] as const)
    assert.deepEqual(await run([row(status, attempts)]),
      { action: "resend", reason: "outbox-row-resurrected", resurrects: 1 })
  assert.deepEqual(await run([row("dead", 5)], false),
    { action: "inflight", reason: "outbox-row-exists-inflight", resurrects: 1 })
  // Unknown/malformed/mismatched identity: never claim sent/complete.
  for (const existing of [[], [row("bogus", 0)], [row("sent", "x")],
    [row("sent", 1, { recipient: "other@example.test" })],
    [row("sent", 1, { event_id: "evt-2" })],
    [row("sent", 1, { kind: "acceptance" })], [row("sent", 1), row("sent", 1)]])
    assert.equal((await run(existing)).action, "unknown")
  // Production wiring: sendViaOutbox resolves existing rows through
  // the seam instead of blanket sent:false.
  const { readFileSync } = await import("node:fs")
  const server = readFileSync(new URL("../lib/outbox-entrypoints.ts", import.meta.url), "utf8")
  assert.match(server, /sendViaOutboxFlow\(/)
  assert.doesNotMatch(server, /reason: "outbox-row-exists"/)
})

test("WB107 dead outbox resurrect SQL fenced to dead rows only", async () => {
  const flow = await import("../lib/auth-flow.ts") as any
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  try {
    await db.exec(`CREATE TABLE workbench_notification_outbox (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, recipient TEXT NOT NULL,
      subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL,
      attempts INT NOT NULL DEFAULT 0, claim_token TEXT,
      last_reason TEXT, event_id TEXT, next_attempt_at TIMESTAMPTZ)`)
    await db.query(`INSERT INTO workbench_notification_outbox
      (id,kind,recipient,subject,body,status,attempts,event_id) VALUES
      ('dead1','owner-change','o@example.test','s','b','dead',5,'evt-1'),
      ('sent1','owner-change','o@example.test','s','b','sent',1,'evt-1'),
      ('pend1','owner-change','o@example.test','s','b','pending',0,'evt-1')`)
    const first = await db.query(flow.NOTIFICATION_OUTBOX_RESURRECT_DEAD_SQL, ["dead1"])
    assert.equal(first.rows.length, 1)
    const second = await db.query(flow.NOTIFICATION_OUTBOX_RESURRECT_DEAD_SQL, ["dead1"])
    assert.equal(second.rows.length, 0, "second resurrect loses fence")
    for (const id of ["sent1", "pend1"]) {
      const r = await db.query(flow.NOTIFICATION_OUTBOX_RESURRECT_DEAD_SQL, [id])
      assert.equal(r.rows.length, 0, `${id} never resurrected`)
    }
    const rows = (await db.query(
      "SELECT id,status,attempts FROM workbench_notification_outbox ORDER BY id")).rows as any[]
    assert.deepEqual(rows.map((r) => [r.id, r.status, r.attempts]),
      [["dead1", "pending", 0], ["pend1", "pending", 0], ["sent1", "sent", 1]])
  } finally { await db.close() }
})

test("WB108 durable issuance_seq orders identical-timestamp resets", async () => {
  const flow = await import("../lib/auth-flow.ts") as any
  const { PGlite } = await import("@electric-sql/pglite")
  const { readFileSync } = await import("node:fs")
  const db = new PGlite()
  try {
    await db.exec(`CREATE TABLE public.workbench_schema_migrations (
        version INT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE public.workbench_password_resets (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL,
        purpose TEXT NOT NULL, used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL);
      INSERT INTO public.workbench_password_resets
        (id,user_id,token_hash,purpose,used_at,created_at,expires_at) VALUES
        ('legacy-live','u1','h1','FORGOT_PASSWORD',NULL,'2027-01-02T00:00:00Z','2027-01-02T00:15:00Z'),
        ('legacy-used','u1','h2','FORGOT_PASSWORD','2027-01-02T00:05:00Z','2027-01-02T00:00:00Z','2027-01-02T00:15:00Z')`)
    await db.exec(readFileSync(new URL(
      "../db/migrations/0009_reset_issuance_order.sql", import.meta.url), "utf8"))
    // Legacy unused reset: issuance order unknowable -> invalidated
    // fail-closed by the migration, never guessed.
    const legacy = (await db.query(
      "SELECT id, used_at IS NOT NULL AS dead, issuance_seq FROM public.workbench_password_resets ORDER BY id")).rows as any[]
    assert.deepEqual(legacy.map((r) => [r.id, r.dead]), [
      ["legacy-live", true], ["legacy-used", true]])
    assert.ok(legacy.every((r) => r.issuance_seq !== null))
    // Identical created_at AND expires_at: only issuance_seq orders
    // them. Insert older, failed, newer in issuance order.
    for (const [id, user, purpose] of [
      ["same-older", "u1", "FORGOT_PASSWORD"],
      ["failed", "u1", "FORGOT_PASSWORD"],
      ["same-newer", "u1", "FORGOT_PASSWORD"],
      ["forced", "u1", "FORCED_FIRST_LOGIN"],
      ["other-user", "u2", "FORGOT_PASSWORD"],
    ] as const)
      await db.query(`INSERT INTO public.workbench_password_resets
        (id,user_id,token_hash,purpose,created_at,expires_at)
        VALUES ($1,$2,'h',$3,'2027-01-02T01:00:00Z','2027-01-02T01:15:00Z')`,
        [id, user, purpose])
    const seqs = (await db.query(
      "SELECT id, issuance_seq FROM public.workbench_password_resets WHERE id LIKE 'same-%' OR id='failed' ORDER BY issuance_seq")).rows as any[]
    assert.deepEqual(seqs.map((r) => r.id), ["same-older", "failed", "same-newer"])
    await db.query(flow.RESET_KILL_FALLBACK_SQL, ["u1", "failed"])
    const rows = (await db.query(
      "SELECT id, used_at IS NOT NULL AS dead FROM public.workbench_password_resets ORDER BY id")).rows as any[]
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.id, r.dead])), {
      failed: true, forced: false, "legacy-live": true,
      "legacy-used": true, "other-user": false,
      "same-newer": false, "same-older": true,
    })
  } finally { await db.close() }
})

test("WB108 resurrected outbox row claimable only after retry delay", async () => {
  const flow = await import("../lib/auth-flow.ts") as any
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  try {
    await db.exec(`CREATE TABLE workbench_notification_outbox (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, recipient TEXT NOT NULL,
      subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL,
      attempts INT NOT NULL DEFAULT 0, claim_token TEXT,
      claimed_at TIMESTAMPTZ, last_reason TEXT, event_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      next_attempt_at TIMESTAMPTZ)`)
    await db.query(`INSERT INTO workbench_notification_outbox
      (id,kind,recipient,subject,body,status,attempts,event_id)
      VALUES ('dead1','owner-change','o@example.test','s','b','dead',5,'evt-1')`)
    const resurrected = await db.query(
      flow.NOTIFICATION_OUTBOX_RESURRECT_DEAD_SQL, ["dead1"])
    assert.equal(resurrected.rows.length, 1)
    // Crash-before-resend window: not claimable before the delay.
    const early = await db.query(flow.NOTIFICATION_OUTBOX_CLAIM_SQL, [10, "claim-early"])
    assert.equal(early.rows.length, 0, "unclaimable before retry delay")
    // Delay elapsed: claimable exactly once.
    await db.query(`UPDATE workbench_notification_outbox
      SET next_attempt_at = NOW() - interval '1 second' WHERE id = 'dead1'`)
    const due = await db.query(flow.NOTIFICATION_OUTBOX_CLAIM_SQL, [10, "claim-due"])
    assert.deepEqual(due.rows.map((r: any) => r.id), ["dead1"])
    const again = await db.query(flow.NOTIFICATION_OUTBOX_CLAIM_SQL, [10, "claim-again"])
    assert.equal(again.rows.length, 0, "claimed row not re-claimable inside lease")
  } finally { await db.close() }
})

test("WB109 production-path initial+retry+resurrect emit same provider key", async () => {
  const flow = await import("../lib/auth-flow.ts") as any
  assert.equal(typeof flow.sendViaOutboxFlow, "function")
  assert.equal(typeof flow.retryOutboxRowFlow, "function")
  const { PGlite } = await import("@electric-sql/pglite")
  const { readFileSync } = await import("node:fs")
  const db = new PGlite()
  try {
    await db.exec(`CREATE TABLE workbench_notification_outbox (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, recipient TEXT NOT NULL,
      subject TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', attempts INT NOT NULL DEFAULT 0,
      claim_token TEXT, claimed_at TIMESTAMPTZ, last_reason TEXT,
      event_id TEXT, sent_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      next_attempt_at TIMESTAMPTZ)`)
    process.env.RESEND_API_KEY = "test-key"
    process.env.WORKBENCH_EMAIL_FROM = "wb@example.test"
    const eventId = crypto.randomUUID()
    const to = `${"a".repeat(120)}@example.test`
    const id = flow.outboxRowIdForEventRecipient(eventId, to)
    const keys: string[] = []
    let providerOk = false
    const send = (idempotencyKey: string) => sendEmail(
      "owner-change", to, "s", "b", { idempotencyKey,
        sleep: async () => {},
        fetchFn: (async (_u: string, init: any) => {
          keys.push(init.headers["Idempotency-Key"])
          return providerOk ? { ok: true, status: 200 }
            : { ok: false, status: 500 }
        }) as never })
    const deps = {
      id, kind: "owner-change", recipient: to, boundEventId: eventId, send,
      insert: async () => (await db.query(
        flow.NOTIFICATION_OUTBOX_INSERT_SQL,
        [id, "owner-change", to, "s", "b", eventId])).rows,
      readExisting: async () => (await db.query(
        flow.NOTIFICATION_OUTBOX_EXISTING_SQL, [id])).rows,
      resurrectDead: async () => (await db.query(
        flow.NOTIFICATION_OUTBOX_RESURRECT_DEAD_SQL, [id])).rows.length === 1,
      mark: async (status: string, reason: string | null) => (await db.query(
        flow.NOTIFICATION_OUTBOX_MARK_SQL, [id, status, reason])).rows,
    }
    // Initial production path: provider 500 (bounded retry inside
    // sendEmail, same key), row marked failed, not sent.
    const initial = await flow.sendViaOutboxFlow(deps)
    assert.equal(initial.sent, false)
    assert.ok(keys.length >= 1)
    assert.ok(keys.every((k) => k === keys[0]))
    assert.equal(keys[0], flow.providerIdempotencyKeyForOutboxRow(id))
    assert.match(keys[0], /^[A-Za-z0-9_-]{1,128}$/)
    // Retry worker path: claim due row, resend, finalize sent --
    // identical provider key to the initial attempt.
    await db.query(`UPDATE workbench_notification_outbox
      SET next_attempt_at = NOW() - interval '1 second' WHERE id = $1`, [id])
    const claimed = (await db.query(
      flow.NOTIFICATION_OUTBOX_CLAIM_SQL, [10, "claim-109"])).rows as any[]
    assert.deepEqual(claimed.map((r) => r.id), [id])
    providerOk = true
    const before = keys.length
    const retry = await flow.retryOutboxRowFlow({
      id: claimed[0].id, send,
      finalize: async (status: string, reason: string | null) =>
        (await db.query(flow.NOTIFICATION_OUTBOX_FINALIZE_SQL,
          [id, "claim-109", status, reason])).rows,
    })
    assert.equal(retry.result.sent, true)
    assert.equal(keys.length, before + 1)
    assert.equal(keys[keys.length - 1], keys[0],
      "retry emits identical provider key as initial")
    // Dead-row resurrection resend: same row, same key again.
    await db.query(`UPDATE workbench_notification_outbox
      SET status='dead', attempts=5, claim_token=NULL WHERE id=$1`, [id])
    const resurrect = await flow.sendViaOutboxFlow(deps)
    assert.equal(resurrect.sent, true)
    assert.equal(keys[keys.length - 1], keys[0],
      "resurrected resend emits identical provider key")
    const row = (await db.query(
      "SELECT status FROM workbench_notification_outbox WHERE id=$1",
      [id])).rows as any[]
    assert.equal(row[0].status, "sent")
    // Wiring: production server uses both flows, no raw-key path;
    // email-core docs no longer claim the raw row id is the key.
    const server = readFileSync(
      new URL("../lib/outbox-entrypoints.ts", import.meta.url), "utf8")
    assert.match(server, /sendViaOutboxFlow\(/)
    assert.match(server, /retryOutboxRowFlow\(/)
    assert.doesNotMatch(server, /idempotencyKey: row\.id/)
    const emailCore = readFileSync(
      new URL("../lib/email-core.ts", import.meta.url), "utf8")
    assert.doesNotMatch(emailCore, /Idempotency-Key \(the outbox row id\)/)
    assert.match(emailCore, /providerIdempotencyKeyForOutboxRow/)
  } finally { await db.close() }
})

test("WB110 actual server entrypoints initial+retry+resurrect same key", async () => {
  // GPT 8306270964: invoke the ACTUAL sendViaOutbox /
  // retryNotificationOutbox entrypoint implementations (the same
  // factory production auth-server instantiates) with injected
  // DB/provider boundaries -- not the shared flows directly.
  const entry = await import("../lib/outbox-entrypoints.ts") as any
  const flow = await import("../lib/auth-flow.ts") as any
  const { readFileSync } = await import("node:fs")
  assert.equal(typeof entry.createOutboxEntrypoints, "function")
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  try {
    await db.exec(`CREATE TABLE workbench_notification_outbox (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, recipient TEXT NOT NULL,
      subject TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', attempts INT NOT NULL DEFAULT 0,
      claim_token TEXT, claimed_at TIMESTAMPTZ, last_reason TEXT,
      event_id TEXT, sent_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      next_attempt_at TIMESTAMPTZ)`)
    const keys: string[] = []
    let providerOk = false
    let schemaVerified = 0
    let cleaned = 0
    const { sendViaOutbox, retryNotificationOutbox } =
      entry.createOutboxEntrypoints({
        database: () => ({
          query: async (text: string, params: unknown[]) =>
            (await db.query(text, params as never[])).rows,
        }),
        sendEmail: async (_k: string, _to: string, _s: string,
          _t: string, opts: any) => {
          keys.push(opts.idempotencyKey)
          return providerOk ? { sent: true }
            : { sent: false, reason: "provider-500" }
        },
        listOwnerEmails: async () => [],
        verifySchema: async () => { schemaVerified += 1 },
        cleanup: async () => { cleaned += 1 },
        randomUUID: () => crypto.randomUUID(),
      })
    const eventId = crypto.randomUUID()
    const to = `${"b".repeat(120)}@example.test`
    const id = flow.outboxRowIdForEventRecipient(eventId, to)
    // Actual initial entrypoint: provider failure, row failed.
    const initial = await sendViaOutbox(
      "owner-change", to, "s", "b", eventId)
    assert.equal(initial.sent, false)
    assert.deepEqual(keys, [flow.providerIdempotencyKeyForOutboxRow(id)])
    // Actual retry entrypoint claims due row and resends: same key,
    // schema verify + cleanup seams exercised, row sent.
    await db.query(`UPDATE workbench_notification_outbox
      SET next_attempt_at = NOW() - interval '1 second' WHERE id = $1`, [id])
    providerOk = true
    const retry = await retryNotificationOutbox(20)
    assert.deepEqual(retry, { claimed: 1, sent: 1, dead: 0 })
    assert.equal(schemaVerified, 1)
    assert.equal(cleaned, 1)
    assert.equal(keys.length, 2)
    assert.equal(keys[1], keys[0], "retry entrypoint same provider key")
    // Dead-row resurrection through actual initial entrypoint again.
    await db.query(`UPDATE workbench_notification_outbox
      SET status='dead', attempts=5, claim_token=NULL WHERE id=$1`, [id])
    const resurrect = await sendViaOutbox(
      "owner-change", to, "s", "b", eventId)
    assert.equal(resurrect.sent, true)
    assert.equal(keys.length, 3)
    assert.equal(keys[2], keys[0], "resurrect entrypoint same provider key")
    const row = (await db.query(
      "SELECT status FROM workbench_notification_outbox WHERE id=$1",
      [id])).rows as any[]
    assert.equal(row[0].status, "sent")
    // Production auth-server instantiates this factory with the real
    // Neon database()/sendEmail/verifyAuthSchema seams and exports
    // the retry entrypoint; no parallel implementation remains.
    const server = readFileSync(
      new URL("../lib/auth-server.ts", import.meta.url), "utf8")
    assert.match(server, /createOutboxEntrypoints\(/)
    assert.match(server, /export const retryNotificationOutbox/)
    assert.doesNotMatch(server, /async function sendViaOutbox\(/)
    assert.doesNotMatch(server, /export async function retryNotificationOutbox/)
  } finally { await db.close() }
})
