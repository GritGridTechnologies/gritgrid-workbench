import assert from "node:assert/strict"
import { register } from "node:module"
import test from "node:test"
import type { WorkbenchRole } from "../lib/workbench-helpers.ts"
import { routeTestState } from "./stubs/route-test-state.ts"

/**
 * Route-level auth regression tests (PR #7 P1 follow-up): execute the real
 * app/api/ai/[...path]/route.ts handler with the session/auth layer and the
 * upstream proxy mocked, and prove that rejected requests return 401/403
 * WITHOUT the upstream proxy (and its server-side backend credential) ever
 * being invoked.
 *
 * node:test cannot resolve the route's "next/server" or "@/..." specifiers,
 * so a resolve hook remaps them before the route is imported:
 *   next/server            -> tests/stubs/next-server.ts
 *   @/lib/auth-server      -> tests/stubs/auth-server.ts (mocked session)
 *   @/lib/ai/client        -> tests/stubs/ai-client.ts (recorded upstream)
 *   @/lib/workbench-helpers, @/lib/ceo-centre -> the real implementations
 * No production code is changed for testability.
 */
const here = new URL(".", import.meta.url)
const specifierMap: Record<string, string> = {
  "next/server": new URL("stubs/next-server.ts", here).href,
  "@/lib/auth-server": new URL("stubs/auth-server.ts", here).href,
  "@/lib/ai/client": new URL("stubs/ai-client.ts", here).href,
  "@/lib/workbench-helpers": new URL("../lib/workbench-helpers.ts", here).href,
  "@/lib/ceo-centre": new URL("../lib/ceo-centre.ts", here).href,
}
const loaderSource = `
let specifierMap = {}
export function initialize(data) { specifierMap = data.specifierMap }
export function resolve(specifier, context, nextResolve) {
  const url = specifierMap[specifier]
  if (url) return { url, shortCircuit: true }
  return nextResolve(specifier, context)
}
`
register(`data:text/javascript,${encodeURIComponent(loaderSource)}`, {
  parentURL: import.meta.url,
  data: { specifierMap },
} as Parameters<typeof register>[1])

const route = await import("../app/api/ai/[...path]/route.ts")

async function call(
  method: "GET" | "POST",
  path: string,
  role: WorkbenchRole | null,
  upstreamStatus = 200,
) {
  const state = routeTestState()
  state.sessionRole = role
  state.upstreamCalls = []
  state.upstreamStatus = upstreamStatus
  const request = {
    method,
    nextUrl: new URL(`http://workbench.test/api/ai/${path}`),
    text: async () => (method === "GET" ? "" : JSON.stringify({ title: "test" })),
  }
  const response = await route[method](
    request as never,
    { params: Promise.resolve({ path: path.split("/") }) },
  )
  return { response, upstream: state.upstreamCalls }
}

test("route: logged-out GET /tasks -> 401, upstream not called", async () => {
  const { response, upstream } = await call("GET", "tasks", null)
  assert.equal(response.status, 401)
  assert.deepEqual(await response.json(), { detail: "Authentication required" })
  assert.equal(upstream.length, 0)
})

test("route: logged-out GET /approvals -> 401, upstream not called", async () => {
  const { response, upstream } = await call("GET", "approvals", null)
  assert.equal(response.status, 401)
  assert.deepEqual(await response.json(), { detail: "Authentication required" })
  assert.equal(upstream.length, 0)
})

test("route: authenticated EMPLOYEE GET /tasks -> allowed, proxied once", async () => {
  const { response, upstream } = await call("GET", "tasks", "EMPLOYEE")
  assert.equal(response.status, 200)
  assert.deepEqual(upstream, [{ path: "/tasks", method: "GET", tokenKind: "general" }])
})

test("route: EMPLOYEE mutation POST /tasks -> 403, upstream not called", async () => {
  const { response, upstream } = await call("POST", "tasks", "EMPLOYEE")
  assert.equal(response.status, 403)
  assert.deepEqual(await response.json(), { detail: "You are not authorized for this action" })
  assert.equal(upstream.length, 0)
})

test("route: MANAGER mutation POST /tasks -> allowed, proxied once", async () => {
  const { response, upstream } = await call("POST", "tasks", "MANAGER")
  assert.equal(response.status, 200)
  assert.deepEqual(upstream, [{ path: "/tasks", method: "POST", tokenKind: "general" }])
})

test("route: non-OWNER (MANAGER) approval decision -> 403, upstream not called", async () => {
  const { response, upstream } = await call("POST", "approvals/1/approve", "MANAGER")
  assert.equal(response.status, 403)
  assert.deepEqual(await response.json(), { detail: "You are not authorized for this action" })
  assert.equal(upstream.length, 0)
})

test("route: OWNER approval decision -> allowed, approver token kind", async () => {
  const { response, upstream } = await call("POST", "approvals/1/approve", "OWNER")
  assert.equal(response.status, 200)
  assert.deepEqual(upstream, [{ path: "/approvals/1/approve", method: "POST", tokenKind: "approver" }])
})

test("route: GET /health remains intentionally public (logged out)", async () => {
  const { response, upstream } = await call("GET", "health", null)
  assert.equal(response.status, 200)
  assert.deepEqual(upstream, [{ path: "/health", method: "GET", tokenKind: "none" }])
})

test("route: logged-out GET orchestrator/catalog -> 401, upstream not called", async () => {
  const { response, upstream } = await call("GET", "orchestrator/catalog", null)
  assert.equal(response.status, 401); assert.equal(upstream.length, 0)
})
test("route: EMPLOYEE GET orchestrator/catalog -> proxied once, general token", async () => {
  const { response, upstream } = await call("GET", "orchestrator/catalog", "EMPLOYEE")
  assert.equal(response.status, 200)
  assert.deepEqual(upstream, [{ path: "/orchestrator/catalog", method: "GET", tokenKind: "general" }])
})
test("route: POST orchestrator/catalog -> 405 before auth/upstream, even OWNER", async () => {
  for (const role of ["OWNER", null] as const) {
    const { response, upstream } = await call("POST", "orchestrator/catalog", role)
    assert.equal(response.status, 405); assert.equal(upstream.length, 0)
  }
})

test("route: OWNER approval decision upstream 403 -> 502 backend-auth diagnostic, names only", async () => {
  const { response, upstream } = await call("POST", "approvals/1/approve", "OWNER", 403)
  assert.equal(response.status, 502)
  const body = await response.json() as { detail: string }
  assert.match(body.detail, /authentication failed/)
  assert.match(body.detail, /GRITGRID_AI_APPROVER_TOKEN/)
  assert.match(body.detail, /API_PRINCIPAL_TOKENS/)
  assert.match(body.detail, /workbench-approver/)
  assert.deepEqual(upstream, [{ path: "/approvals/1/approve", method: "POST", tokenKind: "approver" }])
})

test("route: non-decision upstream 403 passes through unchanged (no approver diagnostic)", async () => {
  const { response } = await call("GET", "tasks", "EMPLOYEE", 403)
  assert.equal(response.status, 403)
  const body = await response.json() as { detail?: string }
  assert.doesNotMatch(String(body.detail ?? ""), /GRITGRID_AI_APPROVER_TOKEN/)
})

test("route: OWNER approval decision upstream 401 -> 502 approver diagnostic (unchanged)", async () => {
  const { response } = await call("POST", "approvals/1/reject", "OWNER", 401)
  assert.equal(response.status, 502)
  const body = await response.json() as { detail: string }
  assert.match(body.detail, /GRITGRID_AI_APPROVER_TOKEN/)
})
