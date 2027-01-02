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
    status: 200, body: { ok: true, claimed: 3, sent: 2, dead: 1, alerted: false },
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

test("WB116 dead-letter alert: disabled by default, counts only", async () => {
  const alerts: unknown[] = []
  const base = { authorization: `Bearer ${SECRET}`, secret: SECRET,
    enabled: "true", onDeadLetter: (a: unknown) => { alerts.push(a) } }
  // Disabled (unset / not exactly "true"): sink never called.
  for (const alertEnabled of [undefined, "", "false", "TRUE", "1"]) {
    const r = await handleOutboxRetryCron({ ...base, alertEnabled,
      retry: async () => ({ claimed: 3, sent: 2, dead: 1 }) })
    assert.deepEqual(r.body, { ok: true, claimed: 3, sent: 2, dead: 1, alerted: false })
  }
  assert.deepEqual(alerts, [])
  // Enabled + dead>0: exactly one counts-only alert, no content fields.
  const r = await handleOutboxRetryCron({ ...base, alertEnabled: "true",
    retry: async () => ({ claimed: 3, sent: 2, dead: 1 }) })
  assert.deepEqual(r.body, { ok: true, claimed: 3, sent: 2, dead: 1, alerted: true })
  assert.deepEqual(alerts, [{ event: "workbench-outbox-dead-letter-alert",
    claimed: 3, sent: 2, dead: 1 }])
  // Enabled but nothing dead: no alert.
  const r2 = await handleOutboxRetryCron({ ...base, alertEnabled: "true",
    retry: async () => ({ claimed: 2, sent: 2, dead: 0 }) })
  assert.deepEqual(r2.body, { ok: true, claimed: 2, sent: 2, dead: 0, alerted: false })
  assert.equal(alerts.length, 1)
  // Alert sink failure never masks a successful retry.
  const r3 = await handleOutboxRetryCron({ ...base, alertEnabled: "true",
    onDeadLetter: () => { throw new Error("sink down") },
    retry: async () => ({ claimed: 1, sent: 0, dead: 1 }) })
  assert.deepEqual(r3, { status: 200,
    body: { ok: true, claimed: 1, sent: 0, dead: 1, alerted: false } })
})

test("WB116 route + runbook: alert env wired, disabled, documented", () => {
  const route = read("app/api/cron/outbox-retry/route.ts")
  assert.match(route, /WORKBENCH_DEAD_LETTER_ALERT_ENABLED/)
  assert.match(route, /onDeadLetter/)
  const runbook = read("docs/outbox-dead-letter-runbook.md")
  assert.match(runbook, /disabled by default/i)
  assert.match(runbook, /WORKBENCH_DEAD_LETTER_ALERT_ENABLED/)
  assert.match(runbook, /counts only/i)
  assert.match(runbook, /owner approval/i)
  const doc = read("docs/release-residual-inventory.md")
  assert.match(doc, /dead-letter alerting[^.]*disabled/i)
  assert.match(doc, /outbox-dead-letter-runbook/)
})

test("WB117 alert count validation + suppression", async () => {
  const alerts: unknown[] = []
  const base = { authorization: `Bearer ${SECRET}`, secret: SECRET,
    enabled: "true", alertEnabled: "true",
    onDeadLetter: (a: unknown) => { alerts.push(a) } }
  // Malformed/inconsistent counts never reach the sink; the retry
  // response itself is unchanged apart from alerted:false.
  for (const counts of [
    { claimed: -1, sent: 0, dead: 1 },
    { claimed: 3, sent: -1, dead: 1 },
    { claimed: 3.5, sent: 2, dead: 1 },
    { claimed: 3, sent: 1.5, dead: 1 },
    { claimed: 3, sent: 2, dead: 0.5 },
    { claimed: Number.NaN, sent: 0, dead: 1 },
    { claimed: 3, sent: Number.POSITIVE_INFINITY, dead: 1 },
    { claimed: Number.MAX_SAFE_INTEGER + 1, sent: 0, dead: 1 },
    { claimed: "3", sent: 2, dead: 1 },
    { claimed: 1, sent: 1, dead: 1 },
    { claimed: 21, sent: 20, dead: 1 },
  ] as unknown as { claimed: number; sent: number; dead: number }[]) {
    const r = await handleOutboxRetryCron({ ...base,
      retry: async () => counts })
    assert.equal(r.status, 200)
    assert.equal((r.body as { alerted: boolean }).alerted, false)
  }
  assert.deepEqual(alerts, [])
  // Boundary-valid counts still alert exactly once.
  const ok = await handleOutboxRetryCron({ ...base,
    retry: async () => ({ claimed: 20, sent: 19, dead: 1 }) })
  assert.equal((ok.body as { alerted: boolean }).alerted, true)
  assert.equal(alerts.length, 1)
  // Unauthenticated / cron-disabled: retry AND sink both suppressed.
  let retryCalls = 0
  const retry = async () => { retryCalls++; return { claimed: 3, sent: 2, dead: 1 } }
  for (const input of [
    { authorization: null, secret: SECRET, enabled: "true" },
    { authorization: "Bearer wrong-secret-0123456789abcdef", secret: SECRET, enabled: "true" },
    { authorization: `Bearer ${SECRET}`, secret: SECRET, enabled: "false" },
    { authorization: `Bearer ${SECRET}`, secret: SECRET, enabled: undefined },
    { authorization: `Bearer ${SECRET}`, secret: undefined, enabled: "true" },
  ]) {
    const r = await handleOutboxRetryCron({ ...input,
      alertEnabled: "true", onDeadLetter: base.onDeadLetter, retry })
    assert.deepEqual(r, { status: 401, body: { ok: false, reason: "unauthorized" } })
  }
  assert.equal(retryCalls, 0)
  assert.equal(alerts.length, 1)
  // Asynchronously rejecting sink is caught like a sync throw.
  const r = await handleOutboxRetryCron({ ...base,
    onDeadLetter: async () => { throw new Error("async sink down") },
    retry: async () => ({ claimed: 1, sent: 0, dead: 1 }) })
  assert.deepEqual(r, { status: 200,
    body: { ok: true, claimed: 1, sent: 0, dead: 1, alerted: false } })
})

test("WB118 rate-limit/lockout: failures lock, uniform denial, recovery", async () => {
  const { createOutboxRetryCronRateLimiter } = await import("../lib/cron-outbox-retry.ts")
  let calls = 0
  const retry = async () => { calls++; return { claimed: 0, sent: 0, dead: 0 } }
  const limiter = createOutboxRetryCronRateLimiter()
  const t0 = 1_000_000
  const wrong = { authorization: "Bearer wrong-secret-value-0123456789", secret: SECRET, enabled: "true", retry, limiter }
  const right = { authorization: `Bearer ${SECRET}`, secret: SECRET, enabled: "true", retry, limiter }
  // 9 failures: not yet locked, correct secret still runs.
  for (let i = 0; i < 9; i++)
    assert.equal((await handleOutboxRetryCron({ ...wrong, nowMs: t0 + i })).status, 401)
  assert.equal((await handleOutboxRetryCron({ ...right, nowMs: t0 + 100 })).status, 200)
  assert.equal(calls, 1)
  // Success reset the failure count: 9 more failures do not lock.
  for (let i = 0; i < 9; i++)
    await handleOutboxRetryCron({ ...wrong, nowMs: t0 + 40_000 + i })
  // 10th failure inside the window locks for 5 minutes.
  await handleOutboxRetryCron({ ...wrong, nowMs: t0 + 40_100 })
  // During lockout even the correct secret gets the identical 401
  // (no secret-validity oracle) and retry never runs.
  const lockedRight = await handleOutboxRetryCron({ ...right, nowMs: t0 + 41_000 })
  const lockedWrong = await handleOutboxRetryCron({ ...wrong, nowMs: t0 + 41_000 })
  assert.deepEqual(lockedRight, { status: 401, body: { ok: false, reason: "unauthorized" } })
  assert.deepEqual(lockedWrong, lockedRight)
  assert.equal(calls, 1)
  // After lockout expiry the correct secret runs again.
  assert.equal((await handleOutboxRetryCron({ ...right, nowMs: t0 + 40_100 + 5 * 60_000 + 1 })).status, 200)
  assert.equal(calls, 2)
})

test("WB118 authorized runs are rate-limited to one per 30s", async () => {
  const { createOutboxRetryCronRateLimiter } = await import("../lib/cron-outbox-retry.ts")
  let calls = 0
  const retry = async () => { calls++; return { claimed: 1, sent: 1, dead: 0 } }
  const limiter = createOutboxRetryCronRateLimiter()
  const right = { authorization: `Bearer ${SECRET}`, secret: SECRET, enabled: "true", retry, limiter }
  const t0 = 5_000_000
  assert.equal((await handleOutboxRetryCron({ ...right, nowMs: t0 })).status, 200)
  const tooSoon = await handleOutboxRetryCron({ ...right, nowMs: t0 + 29_999 })
  assert.deepEqual(tooSoon, { status: 429, body: { ok: false, reason: "rate-limited" } })
  assert.equal(calls, 1, "rate-limited run must not invoke retry")
  assert.equal((await handleOutboxRetryCron({ ...right, nowMs: t0 + 30_000 })).status, 200)
  assert.equal(calls, 2)
  // Route wires a module-level limiter; still unscheduled/disabled.
  const route = read("app/api/cron/outbox-retry/route.ts")
  assert.match(route, /createOutboxRetryCronRateLimiter/)
  assert.match(route, /limiter: cronRateLimiter/)
})

test("WB119 external dead-letter webhook: disabled default, https counts-only", async () => {
  const { createDeadLetterWebhookSink } = await import("../lib/cron-outbox-retry.ts")
  const alert = { event: "workbench-outbox-dead-letter-alert" as const, claimed: 3, sent: 2, dead: 1 }
  const calls: any[] = []
  const fetchOk = async (url: string, init: any) => { calls.push([url, init]); return { ok: true, status: 204 } }
  // Disabled / unconfigured / unsafe URL: no sink, nothing sent.
  for (const cfg of [
    { enabled: undefined, url: "https://hooks.example.com/x" },
    { enabled: "false", url: "https://hooks.example.com/x" },
    { enabled: "true", url: undefined },
    { enabled: "true", url: "http://hooks.example.com/x" },
    { enabled: "true", url: "https://user:pass@hooks.example.com/x" },
    { enabled: "true", url: "https://localhost/x" },
    { enabled: "true", url: "https://127.0.0.1/x" },
    { enabled: "true", url: "not a url" },
  ]) assert.equal(createDeadLetterWebhookSink({ ...cfg, fetchImpl: fetchOk as any }), undefined, JSON.stringify(cfg))
  assert.equal(calls.length, 0)
  const sink = createDeadLetterWebhookSink({
    enabled: "true", url: "https://hooks.example.com/alerts",
    allowedHosts: "hooks.example.com", token: "tok-123", fetchImpl: fetchOk as any })
  assert.ok(sink)
  await sink(alert)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], "https://hooks.example.com/alerts")
  assert.equal(calls[0][1].method, "POST")
  assert.equal(calls[0][1].redirect, "error")
  assert.equal(calls[0][1].headers.Authorization, "Bearer tok-123")
  assert.deepEqual(JSON.parse(calls[0][1].body), alert)
  assert.ok(calls[0][1].signal instanceof AbortSignal)
  // Non-2xx and network failure reject so handler reports alerted:false.
  const sink500 = createDeadLetterWebhookSink({ enabled: "true",
    url: "https://hooks.example.com/a", allowedHosts: "hooks.example.com",
    fetchImpl: (async () => ({ ok: false, status: 500 })) as any })
  await assert.rejects(() => sink500!(alert))
  // Route wires env-gated webhook beside log sink; still unscheduled.
  const route = read("app/api/cron/outbox-retry/route.ts")
  assert.match(route, /WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_ENABLED/)
  assert.match(route, /createDeadLetterWebhookSink/)
  assert.equal(existsSync(new URL("vercel.json", root)), false)
})

test("WB120 IPv6/private literal SSRF guard + network rejection", async () => {
  const { createDeadLetterWebhookSink } = await import("../lib/cron-outbox-retry.ts")
  const alert = { event: "workbench-outbox-dead-letter-alert" as const, claimed: 3, sent: 2, dead: 1 }
  let calls = 0
  const fetchOk = async () => { calls++; return { ok: true, status: 204 } }
  for (const url of [
    "https://[::1]/x","https://[::]/x","https://[fe80::1]/x","https://[fe9f::1]/x",
    "https://[febf::1]/x","https://[fc00::1]/x","https://[fd00::1]/x",
    "https://[::ffff:127.0.0.1]/x","https://[::ffff:10.0.0.1]/x",
    "https://[::ffff:192.168.1.1]/x","https://[::127.0.0.1]/x",
    "https://0.0.0.1/x","https://10.1.2.3/x","https://172.16.0.1/x","https://172.31.255.1/x",
    "https://192.168.0.1/x","https://169.254.1.1/x","https://100.64.0.1/x","https://100.127.255.1/x",
    "https://foo.localhost/x",
  ]) assert.equal(createDeadLetterWebhookSink({enabled:"true",url,fetchImpl:fetchOk as any}),undefined,url)
  assert.equal(calls,0)
  // Public literals still allowed.
  for (const url of ["https://[2606:4700:4700::1111]/x","https://8.8.8.8/x","https://100.128.0.1/x","https://172.32.0.1/x"])
    assert.ok(createDeadLetterWebhookSink({enabled:"true",url,
      allowedHosts:new URL(url).hostname,fetchImpl:fetchOk as any}),url)
  const sinkNet = createDeadLetterWebhookSink({enabled:"true",url:"https://hooks.example.com/a",
    allowedHosts:"hooks.example.com",
    fetchImpl:(async()=>{throw new Error("network down")}) as any})
  await assert.rejects(()=>sinkNet!(alert),/network down/)
  const route = read("app/api/cron/outbox-retry/route.ts")
  assert.match(route,/console\.error\(JSON\.stringify\(alert\)\)[\s\S]*createDeadLetterWebhookSink/)
  assert.match(route,/enabled but URL unsafe/)
})

test("WB121 special-use literal SSRF guard", async () => {
  const { createDeadLetterWebhookSink } = await import("../lib/cron-outbox-retry.ts")
  let calls = 0
  const fetchOk = async () => { calls++; return { ok: true, status: 204 } }
  for (const url of [
    "https://[fec0::1]/x","https://[feff::1]/x","https://[ff02::1]/x","https://[ff05::1]/x",
    "https://224.0.0.1/x","https://239.255.255.1/x","https://240.0.0.1/x","https://255.255.255.255/x",
    "https://192.0.0.1/x","https://192.0.2.1/x","https://198.18.0.1/x","https://198.19.255.1/x",
    "https://198.51.100.1/x","https://203.0.113.1/x","https://192.88.99.1/x",
    "https://[100::1]/x","https://[64:ff9b::a00:1]/x","https://[64:ff9b:1::1]/x",
    "https://[2001::1]/x","https://[2001:2::1]/x","https://[2001:db8::1]/x",
    "https://[2001:20::1]/x","https://[2002::1]/x","https://[3fff::1]/x","https://[5f00::1]/x",
    "https://[::ffff:224.0.0.1]/x","https://hooks.local/x","https://hooks.internal/x",
    "https://metadata/x","https://hooks.example/x","https://hooks.test/x",
  ]) assert.equal(createDeadLetterWebhookSink({enabled:"true",url,fetchImpl:fetchOk as any}),undefined,url)
  assert.equal(calls,0)
  for (const url of ["https://hooks.example.com/x","https://[2606:4700:4700::1111]/x","https://8.8.8.8/x","https://223.255.255.1/x"])
    assert.ok(createDeadLetterWebhookSink({enabled:"true",url,
      allowedHosts:new URL(url).hostname,fetchImpl:fetchOk as any}),url)
})

test("WB122 webhook exact provider hostname allowlist", async () => {
  const { createDeadLetterWebhookSink } = await import("../lib/cron-outbox-retry.ts")
  let calls = 0
  const fetchOk = async () => { calls++; return { ok: true, status: 204 } }
  const base = { enabled: "true", url: "https://hooks.example.com/alerts", fetchImpl: fetchOk as any }
  // No allowlist, wrong host, wildcard, subdomain, port/path entries: no sink.
  for (const allowedHosts of [undefined, "", "other.example.com",
    "*.example.com", "example.com", "sub.hooks.example.com",
    "hooks.example.com:443", "hooks.example.com/alerts",
    "https://hooks.example.com", "hooks.example.com, *.example.com"])
    assert.equal(createDeadLetterWebhookSink({ ...base, allowedHosts } as any),
      undefined, String(allowedHosts))
  assert.equal(calls, 0)
  // Exact host (case-insensitive, list) allows; IP literal must be exact too.
  assert.ok(createDeadLetterWebhookSink({ ...base,
    allowedHosts: "other.example.com, HOOKS.EXAMPLE.COM" } as any))
  assert.ok(createDeadLetterWebhookSink({ enabled: "true",
    url: "https://8.8.8.8/x", allowedHosts: "8.8.8.8",
    fetchImpl: fetchOk as any } as any))
  assert.equal(createDeadLetterWebhookSink({ enabled: "true",
    url: "https://8.8.8.8/x", allowedHosts: "8.8.4.4",
    fetchImpl: fetchOk as any } as any), undefined)
  const route = read("app/api/cron/outbox-retry/route.ts")
  assert.match(route, /WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_ALLOWED_HOSTS/)
})

test("WB123 webhook canonical endpoint: default port, no query/fragment", async () => {
  const { createDeadLetterWebhookSink } = await import("../lib/cron-outbox-retry.ts")
  const fetchOk = async () => ({ ok: true, status: 204 })
  const mk = (url: string) => createDeadLetterWebhookSink({
    enabled: "true", url, allowedHosts: "hooks.example.com",
    fetchImpl: fetchOk as any } as any)
  for (const url of [
    "https://hooks.example.com:8443/alerts",
    "https://hooks.example.com:22/alerts",
    "https://hooks.example.com/alerts?token=secret",
    "https://hooks.example.com/alerts#frag",
    "https://hooks.example.com./alerts",
  ]) assert.equal(mk(url), undefined, url)
  assert.ok(mk("https://hooks.example.com/alerts"))
  assert.ok(mk("https://hooks.example.com:443/alerts"))
})

test("WB124 webhook bare ?/# delimiters refused (parser normalises them away)", async () => {
  const { createDeadLetterWebhookSink } = await import("../lib/cron-outbox-retry.ts")
  const fetchOk = async () => ({ ok: true, status: 204 })
  const mk = (url: string) => createDeadLetterWebhookSink({
    enabled: "true", url, allowedHosts: "hooks.example.com",
    fetchImpl: fetchOk as any } as any)
  // new URL() reports search/hash as "" for these, so the WB123
  // parsed.search/parsed.hash check cannot see them; the raw
  // configured string must carry no ? or # anywhere.
  for (const url of [
    "https://hooks.example.com/alerts?",
    "https://hooks.example.com/alerts#",
    "https://hooks.example.com/alerts?#",
    "https://hooks.example.com/alerts#?",
    "https://hooks.example.com?",
    "https://hooks.example.com#",
  ]) assert.equal(mk(url), undefined, url)
  assert.ok(mk("https://hooks.example.com/alerts"))
})

test("WB125 webhook raw URL canonical: no encoded delimiters/dot segments/backslash/controls", async () => {
  const { createDeadLetterWebhookSink } = await import("../lib/cron-outbox-retry.ts")
  const fetchOk = async () => ({ ok: true, status: 204 })
  const mk = (url: string) => createDeadLetterWebhookSink({
    enabled: "true", url, allowedHosts: "hooks.example.com",
    fetchImpl: fetchOk as any } as any)
  // GPT/Astra WB124 residual: percent-encoded %3F/%23 stay path
  // data client-side but a downstream decode turns them into
  // query/fragment delimiters; the parser likewise normalises
  // dot segments, backslashes and embedded tab/newline away, so
  // the configured endpoint is not the canonical one reviewed.
  for (const url of [
    "https://hooks.example.com/alerts%3Ftoken=x",
    "https://hooks.example.com/alerts%23frag",
    "https://hooks.example.com/a%2fb",
    "https://hooks.example.com/a%5cb",
    "https://hooks.example.com/a/../alerts",
    "https://hooks.example.com/%2e%2e/alerts",
    "https://hooks.example.com/./alerts",
    "https://hooks.example.com//alerts",
    "https://hooks.example.com\\alerts",
    " https://hooks.example.com/alerts",
    "https://hooks.example.com/alerts ",
    "https://hooks.example.com/al\terts",
    "https://hooks.example.com/al\nerts",
    "https://hooks.example.com/alerts%253Ftoken=x",
  ]) assert.equal(mk(url), undefined, JSON.stringify(url))
  assert.ok(mk("https://hooks.example.com/alerts"))
  assert.ok(mk("https://hooks.example.com/hooks/dead-letter"))
  assert.ok(mk("https://hooks.example.com/a%20b"))
})
