import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  agentAvailability,
  ceoSubmission,
  dependencyState,
  deriveWorkflowStatus,
  groupWorkflows,
  isAllowedAiPath,
  providerRoutingRows,
  safeArtifactUrl,
  summarizeCeoResult,
} from "../lib/ceo-centre.ts"
import { selectBackendTokenKind } from "../lib/workbench-helpers.ts"
import type { TaskRecord } from "../lib/ai/types.ts"

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")

function task(partial: Partial<TaskRecord>): TaskRecord {
  return {
    id: 1, task_id: "t1", title: "T", description: "", assigned_agent: "ceo",
    priority: "normal", status: "pending", input_data: {}, output_data: null,
    error: null, workflow_id: null, depends_on: [], created_at: "2026-01-01T00:00:00Z",
    started_at: null, completed_at: null, claimed_by: null, lease_expires_at: null,
    ...partial,
  }
}

test("proxy allowlist covers existing contracts only, exact shapes", () => {
  for (const ok of [
    "health", "agents", "agents/ceo", "agents/ceo/tasks", "workforce/status",
    "tasks", "tasks/abc", "tasks/abc/execute", "tasks/abc/cancel",
    "orchestrator/run", "orchestrator/workflows/wf-1/resume",
    "artifacts", "artifacts/art-1", "providers", "memory", "memory/3",
    "approvals", "approvals/4/approve", "approvals/4/reject", "events", "runs",
  ]) assert.equal(isAllowedAiPath(ok), true, ok)
  for (const bad of [
    "workforce/metrics", "orchestrator/workflows/wf-1", "orchestrator/workflows//resume",
    "orchestrator/workflows/wf-1/resume/extra", "artifacts/a/b", "approvals/abc/approve",
    "approvals/4/approve/extra", "agents/ceo/tasks/extra", "observability", "external/v1",
    "", "tasks//execute", "../health",
  ]) assert.equal(isAllowedAiPath(bad), false, bad)
})

test("new W6 routes never select the approver token", () => {
  for (const [method, path] of [
    ["POST", "orchestrator/run"],
    ["POST", "orchestrator/workflows/wf-1/resume"],
    ["POST", "agents/ceo/tasks"],
    ["GET", "artifacts/art-1"],
    ["GET", "runs"],
    ["GET", "events"],
  ] as const) assert.equal(selectBackendTokenKind(method, path), "general", path)
  assert.equal(selectBackendTokenKind("POST", "approvals/4/approve"), "approver")
})

test("CEO submission maps plan/execute onto existing contracts, fails closed", () => {
  assert.deepEqual(ceoSubmission("plan", "  Grow  "), {
    path: "/agents/ceo/tasks", body: { goal: "Grow" },
  })
  assert.deepEqual(ceoSubmission("execute", "Grow"), {
    path: "/orchestrator/run", body: { objective: "Grow" },
  })
  assert.equal(ceoSubmission("plan", "   "), null)
  assert.equal(ceoSubmission("execute", "x".repeat(10_001)), null)
  assert.notEqual(ceoSubmission("plan", "x".repeat(10_000)), null)
})

test("agent availability never invents a state", () => {
  assert.equal(agentAvailability({ id: "a", name: "a", availability: "available" }), "available")
  assert.equal(agentAvailability({ id: "a", name: "a", status: "offline" }), "unavailable")
  assert.equal(agentAvailability({ id: "a", name: "a", available: false }), "unavailable")
  assert.equal(agentAvailability({ id: "a", name: "a" }), "unknown")
  assert.equal(agentAvailability({ id: "a", name: "a", status: "busy" }), "unknown")
})

test("workflow grouping and derived status come only from loaded tasks", () => {
  const tasks = [
    task({ id: 1, task_id: "a", workflow_id: "wf-1", status: "completed" }),
    task({ id: 2, task_id: "b", workflow_id: "wf-1", status: "running", depends_on: ["a"] }),
    task({ id: 3, task_id: "c", workflow_id: null, status: "pending" }),
    task({ id: 4, task_id: "d", workflow_id: "wf-2", status: "waiting_for_approval" }),
  ]
  const groups = groupWorkflows(tasks)
  assert.deepEqual(groups.map((g) => g.workflowId), ["wf-1", "wf-2"])
  assert.deepEqual(groups[0].counts, { completed: 1, running: 1 })
  assert.equal(groups[0].derivedStatus, "running")
  assert.equal(groups[1].derivedStatus, "waiting_for_approval")
  assert.equal(deriveWorkflowStatus([]), "unknown")
  assert.equal(deriveWorkflowStatus(["completed", "completed"]), "completed")
  assert.equal(deriveWorkflowStatus(["completed", "failed"]), "failed")
  assert.equal(deriveWorkflowStatus(["cancelled"]), "cancelled")
})

test("dependency state: unknown dependencies are never assumed satisfied", () => {
  const done = task({ id: 1, task_id: "a", status: "completed" })
  const running = task({ id: 2, task_id: "b", status: "running" })
  assert.equal(dependencyState(task({ depends_on: [] }), [done]), "none")
  assert.equal(dependencyState(task({ depends_on: ["a"] }), [done]), "satisfied")
  assert.equal(dependencyState(task({ depends_on: ["b"] }), [done, running]), "waiting")
  assert.equal(dependencyState(task({ depends_on: ["missing"] }), [done]), "unknown")
  assert.equal(dependencyState(task({ depends_on: ["a", "missing"] }), [done]), "unknown")
})

test("CEO result summary parses plan/execute payloads tolerantly", () => {
  const summary = summarizeCeoResult({
    workflow_id: "wf-9", status: "planned", goal: "Grow", summary: "Two steps",
    missing_information: ["budget"],
    tasks: [
      { task_id: "a", title: "Research", assigned_agent: "research", status: "pending", depends_on: [] },
      { task_id: "b", title: "Draft", assigned_agent: "marketing", status: "blocked", depends_on: ["a"] },
    ],
    workflow_result: { counts: { pending: 1, blocked: 1 }, failures: [] },
  })
  assert.equal(summary.workflowId, "wf-9")
  assert.equal(summary.status, "planned")
  assert.deepEqual(summary.missingInformation, ["budget"])
  assert.deepEqual(summary.counts, { pending: 1, blocked: 1 })
  assert.equal(summary.tasks[1].dependsOn[0], "a")
  const empty = summarizeCeoResult(null)
  assert.equal(empty.workflowId, null)
  assert.deepEqual(empty.tasks, [])
  assert.deepEqual(summarizeCeoResult("junk").counts, {})
})

test("provider routing rows and artifact URL safety", () => {
  assert.deepEqual(providerRoutingRows({ text: "openai", image: null }), [
    { capability: "image", provider: null },
    { capability: "text", provider: "openai" },
  ])
  assert.deepEqual(providerRoutingRows(undefined), [])
  assert.equal(safeArtifactUrl("https://example.com/a.png"), "https://example.com/a.png")
  for (const bad of [null, undefined, "", "javascript:alert(1)", "/local/path", "data:text/html,x", "ftp://x/y"]) {
    assert.equal(safeArtifactUrl(bad), null, String(bad))
  }
})

test("W6 client uses only existing backend contracts; no invented endpoints", () => {
  const client = read("../lib/ai/client.ts")
  const centre = read("../lib/ceo-centre.ts")
  const dashboard = read("../components/workbench/workforce-dashboard.tsx")
  assert.match(client, /getArtifact:[\s\S]*\/artifacts\/\$\{encodeURIComponent\(artifactId\)\}/)
  assert.match(client, /resumeWorkflow:[\s\S]*\/orchestrator\/workflows\/\$\{encodeURIComponent\(workflowId\)\}\/resume/)
  assert.match(client, /runObjective:[\s\S]*"\/orchestrator\/run"/)
  assert.match(client, /createCeoTask:[\s\S]*"\/agents\/ceo\/tasks"/)
  for (const source of [client, centre, dashboard]) {
    assert.doesNotMatch(source, /"\/(observability|external|workforce\/metrics)/)
    assert.doesNotMatch(source, /NEXT_PUBLIC_.*TOKEN/)
  }
  // Approval decisions stay OWNER-gated in UI logic.
  assert.match(dashboard, /canDecideApproval\(user\?\.role\)/)
})
