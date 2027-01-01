import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { isAllowedAiMethodPath, isBackendAbsentAiPath } from "../lib/ceo-centre.ts"
import { proxyAuthRoles, selectBackendTokenKind } from "../lib/workbench-helpers.ts"

const doc = readFileSync(new URL("../docs/dashboard-backend-contract.md", import.meta.url), "utf8")

// [method, docPath, concretePath, roles, tokenKind]
const ROWS: Array<[string, string, string, readonly string[] | null, string]> = [
  ["GET", "health", "health", null, "none"],
  ["GET", "agents", "agents", ["OWNER", "MANAGER", "EMPLOYEE"], "general"],
  ["GET", "agents/{name}", "agents/ceo", ["OWNER", "MANAGER", "EMPLOYEE"], "general"],
  ["POST", "agents/ceo/tasks", "agents/ceo/tasks", ["OWNER", "MANAGER"], "general"],
  ["GET", "workforce/status", "workforce/status", ["OWNER", "MANAGER", "EMPLOYEE"], "general"],
  ["GET", "tasks", "tasks", ["OWNER", "MANAGER", "EMPLOYEE"], "general"],
  ["POST", "tasks", "tasks", ["OWNER", "MANAGER"], "general"],
  ["GET", "tasks/{id}", "tasks/abc", ["OWNER", "MANAGER", "EMPLOYEE"], "general"],
  ["POST", "tasks/{id}/execute", "tasks/abc/execute", ["OWNER", "MANAGER"], "general"],
  ["POST", "tasks/{id}/cancel", "tasks/abc/cancel", ["OWNER", "MANAGER"], "general"],
  ["POST", "orchestrator/run", "orchestrator/run", ["OWNER", "MANAGER"], "general"],
  ["POST", "orchestrator/workflows/{id}/resume", "orchestrator/workflows/wf-1/resume", ["OWNER", "MANAGER"], "general"],
  ["GET", "artifacts", "artifacts", ["OWNER", "MANAGER", "EMPLOYEE"], "general"],
  ["GET", "artifacts/{id}", "artifacts/art-1", ["OWNER", "MANAGER", "EMPLOYEE"], "general"],
  ["GET", "providers", "providers", ["OWNER", "MANAGER", "EMPLOYEE"], "general"],
  ["GET", "memory", "memory", ["OWNER", "MANAGER", "EMPLOYEE"], "general"],
  ["POST", "memory", "memory", ["OWNER", "MANAGER"], "general"],
  ["PUT", "memory/{id}", "memory/3", ["OWNER", "MANAGER"], "general"],
  ["DELETE", "memory/{id}", "memory/3", ["OWNER", "MANAGER"], "general"],
  ["GET", "approvals", "approvals", ["OWNER", "MANAGER", "EMPLOYEE"], "general"],
  ["POST", "approvals/{id}/approve", "approvals/4/approve", ["OWNER"], "approver"],
  ["POST", "approvals/{id}/reject", "approvals/4/reject", ["OWNER"], "approver"],
  ["GET", "events", "events", ["OWNER", "MANAGER", "EMPLOYEE"], "general"],
  ["GET", "runs", "runs", ["OWNER", "MANAGER", "EMPLOYEE"], "general"],
]

test("contract doc rows match proxy allowlist, roles and credential selection", () => {
  for (const [method, docPath, concrete, roles, token] of ROWS) {
    assert.ok(doc.includes(`| ${method} | \`${docPath}\` |`), `${method} ${docPath} documented`)
    assert.equal(isAllowedAiMethodPath(method, concrete), true, `${method} ${concrete} allowed`)
    assert.deepEqual(proxyAuthRoles(method, concrete), roles, `${method} ${concrete} roles`)
    assert.equal(selectBackendTokenKind(method, concrete), token, `${method} ${concrete} token`)
  }
})

test("backend-absent shapes stay denied and documented as such", () => {
  for (const [method, path] of [
    ["POST", "orchestrator/techie/run"],
    ["GET", "orchestrator/catalog"],
    ["GET", "orchestrator/workflows/wf-1/events"],
    ["GET", "orchestrator/workflows/wf-1/events/snapshot"],
  ] as const) {
    assert.equal(isBackendAbsentAiPath(path), true, path)
    assert.equal(isAllowedAiMethodPath(method, path), false, `${method} ${path}`)
  }
  assert.ok(doc.includes("NOT VERIFIED"))
})
