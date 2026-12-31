import assert from "node:assert/strict"
import test from "node:test"
import { parseTechieRunResult } from "../lib/techie-status.ts"
import { techieResultDisplay } from "../lib/techie-client.ts"
const ok = { status: "completed", action_performed: true, approval_approved: true,
  approval_required: false, requires_approval: false,
  correlation_id: "corr-12345678", requested_by: "requester",
  approval_id: 12, task_id: "task-pub-1", task_pk: 4242, task_public_id: "task-pub-1", run_id: 7,
  assigned_agent: "whatsapp", agent: "whatsapp",
  execution_receipt: { id: "approval:12", approval_id: 12, task_id: 4242, approved_by: "owner" } }
test("verified bound receipt: approved completed + qa_pending truthful", () => {
  const r = parseTechieRunResult(ok)
  assert.equal(r.receiptVerified, true); assert.equal(r.approvalApproved, true)
  assert.equal(r.actionPerformed, true)
  assert.match(techieResultDisplay(r).headline, /receipt-verified/)
  const q = parseTechieRunResult({ ...ok, status: "qa_pending" })
  assert.equal(q.receiptVerified, true); assert.equal(q.actionPerformed, false)
  assert.notEqual(techieResultDisplay(q).tone, "success")
  assert.match(techieResultDisplay(q).detail, /receipt-verified/)
})
test("forged/mismatched receipt or approval claim never performs", () => {
  for (const p of [
    { ...ok, execution_receipt: null },
    { ...ok, execution_receipt: { id: "approval:13", approval_id: 13, task_id: 4242 } },
    { ...ok, execution_receipt: { id: "approval:12", approval_id: 12, task_id: 999 } },
    { ...ok, approval_id: "12" },
    { ...ok, status: "waiting_for_approval" },
    { ...ok, status: "blocked" },
    // P2: unbound / incomplete / conflicting identity never verifies.
    { ...ok, task_pk: undefined },
    { ...ok, task_id: 999 },
    { ...ok, task_public_id: undefined },
    { ...ok, run_id: undefined },
    { ...ok, assigned_agent: undefined },
    { ...ok, assigned_agent: "sales" },
    { ...ok, correlation_id: undefined },
    { ...ok, requested_by: undefined },
    { ...ok, approval_required: true },
    { ...ok, requires_approval: undefined },
    { ...ok, status: "qa_pending", approval_required: true },
    { ...ok, execution_receipt: { ...ok.execution_receipt, approved_by: undefined } },
    { ...ok, execution_receipt: { ...ok.execution_receipt, approved_by: "Requester" } },
    { ...ok, execution_receipt: { ...ok.execution_receipt, extra: 1 } },
    { ...ok, approval_approved: false },
    { ...ok, approval_approved: "true" },
    { ...ok, execution_receipt: undefined },
  ]) {
    const r = parseTechieRunResult(p)
    assert.equal(r.receiptVerified, false); assert.equal(r.approvalApproved, false)
    assert.equal(r.actionPerformed, false)
  }
})
test("ordinary completed without approval claim unchanged", () => {
  const r = parseTechieRunResult({ status: "completed", action_performed: true })
  assert.equal(r.actionPerformed, true); assert.equal(r.receiptVerified, false)
})
