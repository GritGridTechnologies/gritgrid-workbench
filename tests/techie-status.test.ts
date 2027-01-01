import assert from "node:assert/strict"
import test from "node:test"
import {
  isTechieSuccess,
  normalizeTechieStatus,
  parseTechieRunResult,
  techieRunBody,
  techieStatusLabel,
  techieStatusTone,
} from "../lib/techie-status.ts"
import { isAllowedAiMethodPath, isAllowedAiPath, isBackendAbsentAiPath } from "../lib/ceo-centre.ts"

test("only completed is success; waiting/blocked/failed never are", () => {
  assert.equal(isTechieSuccess("completed"), true)
  for (const s of ["waiting_for_approval", "blocked", "failed", "cancelled",
    "running", "pending", "unknown", "not_completed", "completed_with_errors",
    "", null, undefined, 200, {}]) {
    assert.equal(isTechieSuccess(s), false, String(s))
    assert.notEqual(techieStatusTone(s), "success", String(s))
  }
})

test("tones: blocked/failed/cancelled danger, waiting warning", () => {
  assert.equal(techieStatusTone("blocked"), "danger")
  assert.equal(techieStatusTone("failed"), "danger")
  assert.equal(techieStatusTone("cancelled"), "danger")
  assert.equal(techieStatusTone("waiting_for_approval"), "warning")
  assert.equal(techieStatusTone("garbage"), "neutral")
  assert.equal(normalizeTechieStatus(" Completed "), "completed")
  assert.equal(techieStatusLabel("waiting_for_approval"), "Waiting for approval")
})

test("parse: waiting forces actionPerformed false, keeps approval id", () => {
  const r = parseTechieRunResult({
    status: "waiting_for_approval", action_performed: true,
    approval_required: true, approval_id: 42, result: { sent: true },
  })
  assert.equal(r.status, "waiting_for_approval")
  assert.equal(r.actionPerformed, false)
  assert.equal(r.approvalId, 42)
  assert.equal(r.result, null)
})

test("parse: completed + approval flags downgrades to waiting", () => {
  const r = parseTechieRunResult({
    status: "completed", requires_approval: true, action_performed: true,
  })
  assert.equal(r.status, "waiting_for_approval")
  assert.equal(r.actionPerformed, false)
})

test("parse: malformed payloads fail closed to unknown", () => {
  for (const p of [null, "completed", 200, [], { status: 200 }, {}]) {
    const r = parseTechieRunResult(p)
    assert.equal(r.status, "unknown")
    assert.equal(r.actionPerformed, false)
  }
})

test("parse: genuine completed honours action_performed and result", () => {
  const r = parseTechieRunResult({
    status: "completed", action_performed: true, result: { ok: 1 },
    correlation_id: "c1", agent: "research",
  })
  assert.equal(r.actionPerformed, true)
  assert.deepEqual(r.result, { ok: 1 })
})

test("proxy denies backend-absent techie run path pre-upstream", () => {
  // Backend has no Techie run route while the orchestrator is paused
  // (GPT 8275483839 item 6): the exact shape is backend-absent and must
  // not be admitted by either allowlist, so no token-bearing request is
  // forwarded to a nonexistent route.
  assert.equal(isBackendAbsentAiPath("orchestrator/techie/run"), true)
  assert.equal(isAllowedAiPath("orchestrator/techie/run"), false)
  assert.equal(isAllowedAiMethodPath("POST", "orchestrator/techie/run"), false)
  for (const bad of ["orchestrator/techie", "orchestrator/techie/run/extra",
    "orchestrator/techie/approved-run", "agents/research/run"]) {
    assert.equal(isAllowedAiPath(bad), false, bad)
    assert.equal(isBackendAbsentAiPath(bad), false, bad)
  }
})

test("request body bounded, empty fails closed", () => {
  assert.deepEqual(techieRunBody("  hi "), { objective: "hi" })
  assert.equal(techieRunBody("   "), null)
  assert.equal(techieRunBody("x".repeat(10_001)), null)
})
