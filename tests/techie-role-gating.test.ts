import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { isAllowedAiMethodPath, isAllowedAiPath } from "../lib/ceo-centre.ts"
import {
  canDecideApproval,
  canMutate,
  isApprovalDecisionRequest,
  proxyAuthRoles,
  selectBackendTokenKind,
  type WorkbenchRole,
} from "../lib/workbench-helpers.ts"

/**
 * Server-side role-gating proof for the Techie submit proxy (PR #14).
 * These exercise the exact pure helpers the proxy route
 * (app/api/ai/[...path]/route.ts) calls before attaching the server-side
 * backend credential: isAllowedAiPath (allowlist) then
 * proxyAuthRoles + requireRole (session role check, fail-closed 401/403).
 * Pending/unverified/rejected users can never hold a session
 * (getSession requires status='Active'), so they reach requireRole with
 * no session and get 401 before any upstream call.
 */

const TECHIE = "orchestrator/techie/run"
const ALL_ROLES: WorkbenchRole[] = ["OWNER", "MANAGER", "EMPLOYEE"]

test("Techie submit: POST requires OWNER/MANAGER session server-side", () => {
  assert.equal(isAllowedAiPath(TECHIE), true)
  assert.deepEqual(proxyAuthRoles("POST", TECHIE), ["OWNER", "MANAGER"])
  // EMPLOYEE (and any non-listed role) is refused by requireRole -> 403.
  assert.equal(proxyAuthRoles("POST", TECHIE)?.includes("EMPLOYEE"), false)
  // No public/anonymous path: roles are never null for Techie submit.
  assert.notEqual(proxyAuthRoles("POST", TECHIE), null)
  assert.notEqual(proxyAuthRoles("post", TECHIE), null)
})

test("Techie submit: non-POST methods never get read/public treatment", () => {
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    assert.deepEqual(proxyAuthRoles(method, TECHIE), ["OWNER", "MANAGER"], method)
  }
  // Route rejects non-POST Techie calls outright (405) before
  // auth/upstream via the method+path allowlist (#28 G-W3): POST is
  // the only verb admitted for this path, every other verb is denied
  // by the same table the route checks before requireRole/proxying.
  assert.equal(isAllowedAiMethodPath("POST", TECHIE), true)
  for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
    assert.equal(isAllowedAiMethodPath(method, TECHIE), false, method)
  }
  const route = readFileSync(
    new URL("../app/api/ai/[...path]/route.ts", import.meta.url),
    "utf8",
  )
  assert.match(route, /isAllowedAiMethodPath\(request\.method, path\)/)
  assert.ok(
    route.indexOf("isAllowedAiMethodPath") < route.indexOf("await requireRole"),
    "method guard must run before auth",
  )
  assert.ok(
    route.indexOf("isAllowedAiMethodPath") < route.indexOf("proxyAiRequest("),
    "method guard must run before upstream proxying",
  )
})

test("approved-run is not admitted through the proxy at all", () => {
  for (const bad of [
    "orchestrator/techie/approved-run",
    "orchestrator/techie/run/extra",
    "orchestrator/techie",
    "Orchestrator/techie/run",
    "orchestrator%2Ftechie%2Frun",
    "orchestrator/techie/run ",
  ]) {
    assert.equal(isAllowedAiPath(bad), false, bad)
  }
})

test("approval decisions stay OWNER-only; Techie submit never selects approver token", () => {
  assert.deepEqual(proxyAuthRoles("POST", "approvals/1/approve"), ["OWNER"])
  assert.deepEqual(proxyAuthRoles("POST", "approvals/1/reject"), ["OWNER"])
  assert.equal(isApprovalDecisionRequest("POST", TECHIE), false)
  assert.equal(selectBackendTokenKind("POST", TECHIE), "general")
  for (const role of ALL_ROLES) {
    assert.equal(canDecideApproval(role), role === "OWNER", role)
  }
  assert.equal(canDecideApproval(null), false)
  assert.equal(canDecideApproval(undefined), false)
})

test("mutation gating is fail-closed for missing/unknown roles", () => {
  assert.equal(canMutate("OWNER"), true)
  assert.equal(canMutate("MANAGER"), true)
  assert.equal(canMutate("EMPLOYEE"), false)
  assert.equal(canMutate(null), false)
  assert.equal(canMutate(undefined), false)
})

test("proxy route enforces allowlist + requireRole before upstream, fail-closed", () => {
  const route = readFileSync(
    new URL("../app/api/ai/[...path]/route.ts", import.meta.url),
    "utf8",
  )
  assert.match(route, /if \(!isAllowedAiPath\(path\)\)/)
  assert.match(route, /const authRoles = proxyAuthRoles\(request\.method, path\)/)
  assert.match(route, /await requireRole\(authRoles\)/)
  assert.ok(route.indexOf("!isAllowedAiPath(path)") < route.indexOf("await requireRole"))
  assert.ok(route.indexOf("await requireRole") < route.indexOf("proxyAiRequest("))
  // Auth failure returns the AuthError status (401 no session / 403 wrong
  // role); unexpected auth errors fail closed as 503, never proxy.
  assert.match(route, /error instanceof AuthError/)
  assert.match(route, /status: 503/)
})
