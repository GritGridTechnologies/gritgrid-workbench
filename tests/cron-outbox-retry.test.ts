import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"
import {
  OUTBOX_RETRY_CRON_BATCH, evaluateOutboxRetryCron,
  handleOutboxRetryCron,
} from "../lib/cron-outbox-retry.ts"

/**
 * WB114/WB115: retry cron, disabled/manual by default. WB115:
 * uniform denial (no secret/configuration oracle), high-entropy
 * secret floor, and the real handler invoked with injected
 * env/retry (route integration), not source regex alone.
 */
const root = new URL("../", import.meta.url)
const read = (p: string) => readFileSync(new URL(p, root), "utf8")
const SECRET = "test-cron-secret-0123456789abcdef"
const DENIED = { ok: false, status: 401, reason: "unauthorized" }

test("WB115 cron gate: uniform denial, no oracle, entropy floor", () => {
  const good = {
    authorization: `Bearer ${SECRET}`, secret: SECRET, enabled: "true",
  }
  assert.deepEqual(evaluateOutboxRetryCron(good), { ok: true })
  // Every failure mode is byte-identical: unconfigured, short or
  // low-entropy secret, wrong/missing bearer, disabled flag.
  for (const bad of [
    { ...good, secret: undefined },
    { ...good, secret: "short", authorization: "Bearer short" },
    { ...good, secret: "a".repeat(40), authorization: `Bearer ${"a".repeat(40)}` },
    { ...good, secret: "0123456789".repeat(2), authorization: `Bearer ${"0123456789".repeat(2)}` },
    { ...good, authorization: null },
    { ...good, authorization: SECRET },
    { ...good, authorization: "Bearer wrong-secret-0123456789abcdef" },
    { ...good, authorization: `Bearer ${SECRET}x` },
    { ...good, authorization: `bearer ${SECRET}` },
    { ...good, authorization: `Bearer  ${SECRET}` },
    { ...good, authorization: `Bearer ${SECRET} ` },
    { ...good, enabled: undefined },
    { ...good, enabled: "" },
    { ...good, enabled: "false" },
    { ...good, enabled: "TRUE" },
    { ...good, enabled: "1" },
    { ...good, enabled: " true" },
  ]) {
    assert.deepEqual(evaluateOutboxRetryCron(bad), DENIED)
  }
  assert.equal(OUTBOX_RETRY_CRON_BATCH, 20)
})

test("WB115 handler integration: injected env/retry, counts only", async () => {
  let calls: number[] = []
  const retry = async (batch: number) => {
    calls.push(batch)
    return { claimed: 3, sent: 2, dead: 1 }
  }
  const ok = await handleOutboxRetryCron({
    authorization: `Bearer ${SECRET}`, secret: SECRET,
    enabled: "true", retry,
  })
  assert.deepEqual(ok, {
    status: 200, body: { ok: true, claimed: 3, sent: 2, dead: 1 },
  })
  assert.deepEqual(calls, [20])
  // Denials never invoke retry and are indistinguishable.
  for (const input of [
    { authorization: null, secret: SECRET, enabled: "true" },
    { authorization: `Bearer ${SECRET}`, secret: SECRET, enabled: "false" },
    { authorization: `Bearer ${SECRET}`, secret: undefined, enabled: "true" },
  ]) {
    const denied = await handleOutboxRetryCron({ ...input, retry })
    assert.deepEqual(denied, {
      status: 401, body: { ok: false, reason: "unauthorized" },
    })
  }
  assert.deepEqual(calls, [20], "retry must not run on denial")
  // Retry failure is a generic 500, no internal detail.
  const failed = await handleOutboxRetryCron({
    authorization: `Bearer ${SECRET}`, secret: SECRET, enabled: "true",
    retry: async () => { throw new Error("db exploded with secrets") },
  })
  assert.deepEqual(failed, {
    status: 500, body: { ok: false, reason: "retry-failed" },
  })
})

test("WB115 route wires handler, bounded, unscheduled", () => {
  const route = read("app/api/cron/outbox-retry/route.ts")
  assert.match(route, /handleOutboxRetryCron/)
  assert.match(route, /retry: retryNotificationOutbox/)
  assert.match(route, /process\.env\.CRON_SECRET/)
  assert.match(route, /WORKBENCH_OUTBOX_RETRY_CRON_ENABLED/)
  assert.match(route, /force-dynamic/)
  assert.match(route, /maxDuration = 60/)
  assert.doesNotMatch(route, /recipient|subject|body:/)
  const vercel = existsSync(new URL("vercel.json", root))
    ? read("vercel.json") : ""
  assert.ok(!vercel.includes('"crons"'),
    "no provider cron schedule may ship in this tree")
  const doc = read("docs/release-residual-inventory.md")
  assert.match(doc, /retry cron[^.]*manual/i)
  assert.match(doc, /WORKBENCH_OUTBOX_RETRY_CRON_ENABLED/)
  assert.match(doc, /CRON_SECRET/)
})
