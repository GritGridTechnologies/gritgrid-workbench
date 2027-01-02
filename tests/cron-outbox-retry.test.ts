import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"
import {
  OUTBOX_RETRY_CRON_BATCH, evaluateOutboxRetryCron,
} from "../lib/cron-outbox-retry.ts"

/**
 * WB114: retry cron wiring, safe disabled/manual by default.
 * The gate must fail closed on missing/short secret, missing or
 * wrong Bearer token, and any enable flag other than exactly
 * "true"; no vercel.json crons entry may schedule the route in
 * this tree (scheduling is an owner-approved provider change).
 */
const root = new URL("../", import.meta.url)
const read = (p: string) => readFileSync(new URL(p, root), "utf8")
const SECRET = "test-cron-secret-0123456789"

test("WB114 cron gate fails closed unless secret + bearer + exact enable", () => {
  const good = {
    authorization: `Bearer ${SECRET}`, secret: SECRET, enabled: "true",
  }
  assert.deepEqual(evaluateOutboxRetryCron(good), { ok: true })
  for (const bad of [
    { ...good, secret: undefined },
    { ...good, secret: "short", authorization: "Bearer short" },
    { ...good, authorization: null },
    { ...good, authorization: SECRET },
    { ...good, authorization: "Bearer wrong-secret-0123456789" },
    { ...good, authorization: `Bearer ${SECRET}x` },
    { ...good, authorization: `bearer ${SECRET}` },
  ]) {
    const v = evaluateOutboxRetryCron(bad)
    assert.equal(v.ok, false, JSON.stringify(bad))
  }
  for (const enabled of [undefined, "", "false", "TRUE", "1", " true"]) {
    const v = evaluateOutboxRetryCron({ ...good, enabled })
    assert.deepEqual(v, { ok: false, status: 503, reason: "cron-disabled" })
  }
  assert.equal(OUTBOX_RETRY_CRON_BATCH, 20)
})

test("WB114 route is authenticated, bounded, counts-only, unscheduled", () => {
  const route = read("app/api/cron/outbox-retry/route.ts")
  assert.match(route, /evaluateOutboxRetryCron/)
  assert.match(route, /retryNotificationOutbox\(OUTBOX_RETRY_CRON_BATCH\)/)
  assert.match(route, /force-dynamic/)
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
