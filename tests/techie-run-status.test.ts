import assert from "node:assert/strict"
import test from "node:test"
import { parseTechieRunResult } from "../lib/techie-status.ts"
import { techieResultDisplay } from "../lib/techie-client.ts"

test("consumes authoritative #98 identity on completed and waiting", () => {
  for (const status of ["completed", "waiting_for_approval", "qa_pending"]) {
    const r = parseTechieRunResult({ status, task_id: 4242, task_pk: 4242,
      task_public_id: "task-pub-1", run_id: 7, assigned_agent: "research", agent: "research" })
    assert.equal(r.taskPk, 4242); assert.equal(r.taskPublicId, "task-pub-1")
    assert.equal(r.runId, 7); assert.equal(r.assignedAgent, "research")
    const d = techieResultDisplay(r)
    assert.equal(d.taskPk, 4242); assert.equal(d.runId, 7)
    if (status !== "completed") assert.notEqual(d.tone, "success")
  }
})
test("conflicting aliases and wrong types fail closed to null identity", () => {
  const r = parseTechieRunResult({ status: "completed", task_id: 1, task_pk: 2,
    task_public_id: "a", run_id: "7", assigned_agent: "finance", agent: "research" })
  assert.equal(r.taskPk, null); assert.equal(r.runId, null); assert.equal(r.assignedAgent, null)
  const legacy = parseTechieRunResult({ status: "completed", task_id: "task-pub-1" })
  assert.equal(legacy.taskPk, null); assert.equal(legacy.taskPublicId, "task-pub-1")
  for (const bad of [0, -1, 1.5, true, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(parseTechieRunResult({ status: "completed", task_pk: bad, run_id: bad }).taskPk, null)
  }
})
test("unavailable/malformed claim no identity or success", () => {
  for (const p of [{ status: "unavailable", task_pk: 9, run_id: 9 }, null, "completed"]) {
    const r = parseTechieRunResult(p)
    assert.equal(r.taskPk, null); assert.equal(r.actionPerformed, false)
    assert.notEqual(techieResultDisplay(r).tone, "success")
  }
})
