import assert from "node:assert/strict"
import test from "node:test"
import {
  submitTechieObjective,
  techieResultDisplay,
  TechieSubmitError,
  TECHIE_PROXY_PATH,
  type TechieFetch,
} from "../lib/techie-client.ts"
import { parseTechieRunResult } from "../lib/techie-status.ts"
import { isAllowedAiPath } from "../lib/ceo-centre.ts"

function fakeFetch(status: number, payload: unknown, calls: unknown[] = []): TechieFetch {
  return async (input, init) => {
    calls.push({ input, init })
    return { ok: status >= 200 && status < 300, status, json: async () => payload }
  }
}

test("submits bounded objective to exact proxy path, no identity fields", async () => {
  const calls: { input: string; init: { method: string; body: string } }[] = []
  const r = await submitTechieObjective("  research x ", {
    fetchImpl: fakeFetch(200, { status: "completed", action_performed: false, result: { ok: 1 } }, calls),
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].input, TECHIE_PROXY_PATH)
  assert.equal(calls[0].input, "/api/ai/orchestrator/techie/run")
  assert.equal(calls[0].init.method, "POST")
  assert.deepEqual(JSON.parse(calls[0].init.body), { objective: "research x" })
  assert.equal(r.status, "completed")
})

test("waiting_for_approval: approval id kept, never executed/success", async () => {
  const r = await submitTechieObjective("send email", {
    fetchImpl: fakeFetch(200, {
      status: "waiting_for_approval", action_performed: true,
      approval_required: true, requires_approval: true, approval_id: 42,
      correlation_id: "c9", result: { sent: true },
    }),
  })
  const d = techieResultDisplay(r)
  assert.equal(r.actionPerformed, false)
  assert.equal(d.approvalId, 42)
  assert.equal(d.tone, "warning")
  assert.match(d.headline, /nothing has been executed/)
  assert.match(d.detail, /Approval #42/)
  assert.equal(d.resultText, null)
})

test("completed display distinguishes verified action vs none", () => {
  const a = techieResultDisplay(parseTechieRunResult({ status: "completed", action_performed: true, result: "done" }))
  assert.equal(a.tone, "success"); assert.match(a.headline, /verified/); assert.equal(a.resultText, "done")
  const b = techieResultDisplay(parseTechieRunResult({ status: "completed", action_performed: false, result: { x: 1 } }))
  assert.match(b.headline, /no external action/)
})

test("blocked/failed/unknown never success, malformed fails closed", async () => {
  for (const status of ["blocked", "failed", "cancelled", "garbage"]) {
    const r = await submitTechieObjective("x", { fetchImpl: fakeFetch(200, { status, action_performed: true }) })
    assert.notEqual(techieResultDisplay(r).tone, "success", status)
    assert.equal(r.actionPerformed, false, status)
  }
  const r = await submitTechieObjective("x", { fetchImpl: fakeFetch(200, "completed") })
  assert.equal(r.status, "unknown")
})

test("HTTP errors map truthfully: 401/403/422/500, detail honoured", async () => {
  const cases: [number, string][] = [[401, "auth"], [403, "forbidden"], [422, "validation"], [500, "backend"]]
  for (const [status, kind] of cases) {
    await assert.rejects(
      submitTechieObjective("x", { fetchImpl: fakeFetch(status, { detail: "nope" }) }),
      (e: unknown) => e instanceof TechieSubmitError && e.kind === kind && e.status === status,
    )
  }
})

test("empty/oversized objective fails closed without fetching", async () => {
  let called = 0
  const fetchImpl: TechieFetch = async () => { called++; throw new Error("must not call") }
  await assert.rejects(submitTechieObjective("  ", { fetchImpl }), TechieSubmitError)
  await assert.rejects(submitTechieObjective("x".repeat(10_001), { fetchImpl }), TechieSubmitError)
  assert.equal(called, 0)
})

test("timeout and network failure are unavailable/timeout, not success", async () => {
  const aborting: TechieFetch = async (_i, init) =>
    new Promise((_res, rej) => init.signal.addEventListener("abort", () => {
      const e = new Error("aborted"); e.name = "AbortError"; rej(e)
    }))
  await assert.rejects(
    submitTechieObjective("x", { fetchImpl: aborting, timeoutMs: 5 }),
    (e: unknown) => e instanceof TechieSubmitError && e.kind === "timeout",
  )
  await assert.rejects(
    submitTechieObjective("x", { fetchImpl: async () => { throw new Error("down") } }),
    (e: unknown) => e instanceof TechieSubmitError && e.kind === "unavailable",
  )
})

test("approved-run remains not admitted by proxy allowlist", () => {
  assert.equal(isAllowedAiPath("orchestrator/techie/run"), false) // backend-absent, denied pre-upstream
  assert.equal(isAllowedAiPath("orchestrator/techie/approved-run"), false)
})
