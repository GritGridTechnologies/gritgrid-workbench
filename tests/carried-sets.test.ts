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
