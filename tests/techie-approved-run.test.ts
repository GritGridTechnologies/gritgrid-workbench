import assert from "node:assert/strict"
import test from "node:test"
import { parseTechieRunResult } from "../lib/techie-status.ts"
import { techieResultDisplay } from "../lib/techie-client.ts"
const ok = { status: "completed", action_performed: true, approval_approved: true,
  approval_id: 12, task_pk: 4242, task_public_id: "task-pub-1", run_id: 7,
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
