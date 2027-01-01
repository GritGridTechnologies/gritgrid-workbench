import assert from "node:assert/strict"
import { register } from "node:module"
import test from "node:test"
import { validateProxyQuery } from "../lib/ceo-centre.ts"
import { aiClient, AiApiError, requestAiJson } from "../lib/ai/client.ts"
import { MutationLatch, dispatchWithLatch, reconcileAfterRefresh } from "../lib/mutation-latch.ts"
import { submitTechieObjective, TechieSubmitError } from "../lib/techie-client.ts"
import { classifyBackendFailure } from "../lib/workbench-helpers.ts"
import type { WorkbenchRole } from "../lib/workbench-helpers.ts"
import { routeTestState } from "./stubs/route-test-state.ts"

// F1: latch principalId is required; these cases run as one explicit
// test principal on every acquire/dispatch/reconcile path.
const TEST_PRINCIPAL = "USR-test-principal"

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
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  role: WorkbenchRole | null,
  upstreamStatus = 200,
  options: {
    headers?: Record<string, string>
    body?: string
    segments?: string[]
    bodyStream?: ReadableStream<Uint8Array>
    upstreamBody?: string
    upstreamHeaders?: Record<string, string>
    upstreamError?: string
    signal?: AbortSignal
  } = {},
) {
  const state = routeTestState()
  state.sessionRole = role
  state.upstreamCalls = []
  state.upstreamInits = []
  state.upstreamBodies = []
  state.upstreamStatus = upstreamStatus
  state.upstreamBody = options.upstreamBody
  state.upstreamHeaders = options.upstreamHeaders
  state.upstreamError = options.upstreamError
  const headers = new Headers(options.headers ?? {})
  if (method !== "GET" && !headers.has("content-type")) {
    headers.set("content-type", "application/json")
  }
  const request = {
    method,
    headers,
    nextUrl: new URL(`http://workbench.test/api/ai/${path}`),
    body: options.bodyStream ?? null,
    signal: options.signal,
    text: async () =>
      method === "GET" ? "" : (options.body ?? JSON.stringify({ title: "test" })),
  }
  const response = await route[method](
    request as never,
    { params: Promise.resolve({ path: options.segments ?? path.split("/") }) },
  )
  return { response, upstream: state.upstreamCalls, inits: state.upstreamInits, bodies: state.upstreamBodies }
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
  assert.deepEqual(upstream, [{ path: "/tasks", method: "GET", tokenKind: "general", timeoutMs: 25_000 }])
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
  assert.deepEqual(upstream, [{ path: "/tasks", method: "POST", tokenKind: "general", timeoutMs: 60_000 }])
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
  assert.deepEqual(upstream, [{ path: "/approvals/1/approve", method: "POST", tokenKind: "approver", timeoutMs: 60_000 }])
})

test("route: GET /health remains intentionally public (logged out)", async () => {
  const { response, upstream } = await call("GET", "health", null)
  assert.equal(response.status, 200)
  assert.deepEqual(upstream, [{ path: "/health", method: "GET", tokenKind: "none", timeoutMs: 25_000 }])
})

test("route: backend-absent shapes denied pre-upstream for every role/method", async () => {
  for (const [method, path] of [
    ["GET", "orchestrator/catalog"], ["POST", "orchestrator/catalog"],
    ["POST", "orchestrator/techie/run"],
    ["GET", "orchestrator/workflows/wf1/events"],
    ["GET", "orchestrator/workflows/wf1/events/snapshot"],
  ] as const) {
    for (const role of ["OWNER", "EMPLOYEE", null] as const) {
      const { response, upstream } = await call(method, path, role)
      assert.equal(response.status, 404, `${method} ${path} ${role}`)
      assert.equal(response.headers.get("x-workbench-pre-forward"), "backend-absent-route")
      assert.equal(upstream.length, 0)
    }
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
  assert.deepEqual(upstream, [{ path: "/approvals/1/approve", method: "POST", tokenKind: "approver", timeoutMs: 60_000 }])
})

test("route: non-decision upstream 403 keeps status, canonical detail (no approver diagnostic, no echo)", async () => {
  const { response } = await call("GET", "tasks", "EMPLOYEE", 403, {
    upstreamBody: JSON.stringify({ detail: "upstream-secret-echo-marker" }),
  })
  assert.equal(response.status, 403)
  const body = await response.json() as { detail?: string }
  assert.equal(body.detail, "AI backend refused this request")
  assert.doesNotMatch(String(body.detail ?? ""), /GRITGRID_AI_APPROVER_TOKEN|upstream-secret-echo-marker/)
})

test("route: OWNER approval decision upstream 401 -> 502 approver diagnostic (unchanged)", async () => {
  const { response } = await call("POST", "approvals/1/reject", "OWNER", 401)
  assert.equal(response.status, 502)
  const body = await response.json() as { detail: string }
  assert.match(body.detail, /GRITGRID_AI_APPROVER_TOKEN/)
})

test("route G-W3: method+path deny cases never reach upstream", async () => {
  const denied: Array<["GET" | "POST" | "PUT" | "DELETE", string]> = [
    ["POST", "approvals"],
    ["PUT", "tasks/1"],
    ["DELETE", "tasks/1"],
    ["POST", "health"],
    ["GET", "orchestrator/run"],
    ["GET", "tasks/1/execute"],
    ["POST", "providers"],
  ]
  for (const [method, path] of denied) {
    const { response, upstream } = await call(method, path, "OWNER")
    assert.equal(response.status, 405, `${method} ${path}`)
    assert.equal(upstream.length, 0, `${method} ${path}`)
  }
})

test("route G-W3: encoded-slash and dot segments rejected pre-forward", async () => {
  const slash = await call("GET", "agents/ceo%2Ftasks", "OWNER", 200, {
    segments: ["agents", "ceo/tasks"],
  })
  assert.equal(slash.response.status, 404)
  assert.equal(slash.upstream.length, 0)
  const dot = await call("GET", "tasks/..", "OWNER", 200, {
    segments: ["tasks", ".."],
  })
  assert.equal(dot.response.status, 404)
  assert.equal(dot.upstream.length, 0)
})

test("route G-W3: cross-site / non-JSON mutations rejected, same-origin allowed", async () => {
  const cross = await call("POST", "tasks", "OWNER", 200, {
    headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
  })
  assert.equal(cross.response.status, 403)
  assert.equal(cross.upstream.length, 0)
  const form = await call("POST", "approvals/1/approve", "OWNER", 200, {
    headers: { "content-type": "application/x-www-form-urlencoded" },
  })
  assert.equal(form.response.status, 403)
  assert.equal(form.upstream.length, 0)
  const ok = await call("POST", "tasks", "OWNER", 200, {
    headers: { origin: "http://workbench.test", "sec-fetch-site": "same-origin" },
  })
  assert.equal(ok.response.status, 200)
  assert.equal(ok.upstream.length, 1)
})

test("route G-W3: oversize mutation body rejected 413 before upstream", async () => {
  const big = new TextEncoder().encode(JSON.stringify({ title: "x".repeat(300_000) }))
  const { response, upstream } = await call("POST", "tasks", "OWNER", 200, {
    bodyStream: new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(big); c.close() },
    }),
  })
  assert.equal(response.status, 413)
  assert.equal(upstream.length, 0)
})

test("route G-W3: synchronous mutations use long timeout class", async () => {
  for (const path of ["tasks/1/execute", "orchestrator/workflows/wf1/resume"]) {
    const { response, upstream } = await call("POST", path, "MANAGER")
    assert.equal(response.status, 200, path)
    assert.equal(upstream[0]?.timeoutMs, 60_000, path)
  }
})

test("route: hostile caller headers never reach upstream init", async () => {
  // GPT 8275149709: only Origin/Sec-Fetch-Site/Content-Type are read
  // pre-forward; Authorization/Cookie/X-* must not be copied upstream.
  // The upstream stub records the exact init shape it received.
  const hostile = {
    authorization: "Bearer caller-secret",
    cookie: "gg_session=caller-session; other=1",
    "x-custom": "caller-value",
    "x-forwarded-for": "203.0.113.9",
  }
  const post = await call("POST", "tasks", "OWNER", 200, {
    headers: { ...hostile, origin: "http://workbench.test", "sec-fetch-site": "same-origin" },
  })
  assert.equal(post.response.status, 200)
  assert.deepEqual(post.inits, [{ keys: ["body", "method", "signal"], headers: undefined }])
  assert.doesNotMatch(JSON.stringify(post.inits), /caller-secret|caller-session|caller-value/)
  const get = await call("GET", "tasks", "EMPLOYEE", 200, { headers: hostile })
  assert.equal(get.response.status, 200)
  assert.deepEqual(get.inits, [{ keys: ["body", "method", "signal"], headers: undefined }])
})

test("route: mutation outcome-unknown stays 504 explicit, never generic 502", async () => {
  const { response } = await call("POST", "tasks/1/execute", "MANAGER", 200, {
    upstreamError: "outcome-unknown",
  })
  assert.equal(response.status, 504)
  const body = await response.json() as { detail: string }
  assert.match(body.detail, /outcome is unknown/)
  assert.match(body.detail, /do not resubmit/)
  assert.equal(response.headers.get("x-content-type-options"), "nosniff")
})

test("route: upstream redirect/non-JSON mutation -> 504, read -> 502, no Location/Set-Cookie copy", async () => {
  const redirect = await call("POST", "tasks", "OWNER", 302, {
    upstreamBody: JSON.stringify({}),
    upstreamHeaders: { "Content-Type": "application/json", Location: "https://evil.example/", "Set-Cookie": "x=1" },
  })
  assert.equal(redirect.response.status, 504)
  assert.equal(redirect.response.headers.get("location"), null)
  assert.equal(redirect.response.headers.get("set-cookie"), null)
  const html = await call("GET", "tasks", "EMPLOYEE", 200, {
    upstreamBody: "<html>nope</html>",
    upstreamHeaders: { "Content-Type": "text/html" },
  })
  assert.equal(html.response.status, 502)
  const htmlMutation = await call("POST", "tasks", "OWNER", 200, {
    upstreamBody: "<html>persisted?</html>",
    upstreamHeaders: { "Content-Type": "text/html" },
  })
  assert.equal(htmlMutation.response.status, 504)
})

test("route: streaming body cap — boundary ok, over/lying/multibyte rejected pre-upstream", async () => {
  const streamOf = (chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({
    start(controller) { for (const c of chunks) controller.enqueue(c); controller.close() },
  })
  const exact = new TextEncoder().encode(JSON.stringify({ t: "x".repeat(256 * 1024 - 8) }))
  assert.equal(exact.byteLength, 256 * 1024)
  const ok = await call("POST", "tasks", "OWNER", 200, { bodyStream: streamOf([exact]) })
  assert.equal(ok.response.status, 200)
  const over = await call("POST", "tasks", "OWNER", 200, {
    headers: { "content-length": "10" },
    bodyStream: streamOf([exact, new Uint8Array([120])]),
  })
  assert.equal(over.response.status, 413); assert.equal(over.upstream.length, 0)
  const declared = await call("POST", "tasks", "OWNER", 200, {
    headers: { "content-length": String(256 * 1024 + 1) },
    bodyStream: streamOf([new TextEncoder().encode("{}")]),
  })
  assert.equal(declared.response.status, 413); assert.equal(declared.upstream.length, 0)
  // Content-Length precheck is pre-forward and must carry the marker,
  // exactly like the streaming-cap 413 (GPT 8277730559 residual).
  assert.equal(declared.response.headers.get("x-workbench-pre-forward"), "body-too-large")
  assert.equal(over.response.headers.get("x-workbench-pre-forward"), "body-too-large")
  const multibyte = new TextEncoder().encode(JSON.stringify({ t: "é".repeat(200_000) }))
  assert.ok(multibyte.byteLength > 256 * 1024)
  const multi = await call("POST", "tasks", "OWNER", 200, { bodyStream: streamOf([multibyte]) })
  assert.equal(multi.response.status, 413); assert.equal(multi.upstream.length, 0)
})

test("route: persisted-then-500-with-detail mutation -> 504 outcome-unknown, detail not passed through", async () => {
  for (const status of [500, 502, 503]) {
    const { response } = await call("POST", "tasks", "OWNER", status, {
      upstreamBody: JSON.stringify({ detail: "database exploded after commit, safe to retry" }),
    })
    assert.equal(response.status, 504, String(status))
    const body = await response.json() as { detail: string }
    assert.match(body.detail, /outcome is unknown/)
    assert.match(body.detail, /do not resubmit/)
    assert.doesNotMatch(body.detail, /safe to retry/)
    assert.equal(response.headers.get("x-workbench-pre-forward"), null)
  }
  // Empty-string detail and non-JSON 5xx bodies are outcome-unknown too.
  for (const upstreamBody of [JSON.stringify({ detail: "" }), "<html>boom</html>", ""]) {
    const { response } = await call("POST", "tasks/1/execute", "MANAGER", 500, {
      upstreamBody,
      upstreamHeaders: { "Content-Type": upstreamBody.startsWith("<") ? "text/html" : "application/json" },
    })
    assert.equal(response.status, 504, JSON.stringify(upstreamBody))
    assert.match((await response.json() as { detail: string }).detail, /outcome is unknown/)
  }
  // Exact-match canonical backend-config 503 detail survives read-5xx
  // canonicalisation (sole field) for config classification.
  const read = await call("GET", "tasks", "EMPLOYEE", 503, {
    upstreamBody: JSON.stringify({ detail: "API principal token configuration is invalid" }),
  })
  assert.equal(read.response.status, 503)
  assert.match((await read.response.json() as { detail: string }).detail, /principal token/)
})

test("route: definitive 204/205 mutation and read preserved, no throw, empty body", async () => {
  for (const status of [204, 205]) {
    const mutation = await call("DELETE", "memory/1", "OWNER", status)
    assert.equal(mutation.response.status, status)
    assert.equal(await mutation.response.text(), "")
    const read = await call("GET", "tasks", "EMPLOYEE", status)
    assert.equal(read.response.status, status)
    assert.equal(await read.response.text(), "")
  }
})

test("route: invalid/empty/null JSON 2xx mutation -> 504 outcome-unknown, read -> 502", async () => {
  for (const upstreamBody of ["", "not json{", "null", "  "]) {
    const mutation = await call("POST", "tasks", "OWNER", 201, { upstreamBody })
    assert.equal(mutation.response.status, 504, JSON.stringify(upstreamBody))
    assert.match((await mutation.response.json() as { detail: string }).detail, /outcome is unknown/)
    const read = await call("GET", "tasks", "EMPLOYEE", 200, { upstreamBody })
    assert.equal(read.response.status, 502, JSON.stringify(upstreamBody))
  }
  // Valid JSON 2xx (object and array) still passes through.
  const ok = await call("POST", "tasks", "OWNER", 201, { upstreamBody: JSON.stringify({ id: 1 }) })
  assert.equal(ok.response.status, 201)
  assert.deepEqual(await ok.response.json(), { id: 1 })
})

test("route: null request body is empty — no unbounded text() fallback", async () => {
  // call() supplies a huge body only via request.text(); with a null
  // body stream the route must forward no body, never buffer text().
  const { response, upstream, bodies } = await call("POST", "tasks/1/execute", "MANAGER", 200, {
    body: "x".repeat(1_000_000),
  })
  assert.equal(response.status, 200)
  assert.equal(upstream.length, 1)
  assert.deepEqual(bodies, [undefined])
})

test("route: pre-forward config 503 on mutation is marked pre-forward, not outcome-unknown", async () => {
  const { response } = await call("POST", "tasks", "OWNER", 200, { upstreamError: "config" })
  assert.equal(response.status, 503)
  assert.equal(response.headers.get("x-workbench-pre-forward"), "backend-config")
  assert.match((await response.json() as { detail: string }).detail, /GRITGRID_AI_API_TOKEN/)
})

test("route: persisted-then-408 mutation -> 504 outcome-unknown; read 408 passes through", async () => {
  for (const upstreamBody of [
    JSON.stringify({ detail: "timed out after commit, safe to retry" }),
    JSON.stringify({ detail: "" }),
    "<html>timeout</html>",
    "",
  ]) {
    const { response } = await call("POST", "tasks/1/execute", "MANAGER", 408, {
      upstreamBody,
      upstreamHeaders: { "Content-Type": upstreamBody.startsWith("<") ? "text/html" : "application/json" },
    })
    assert.equal(response.status, 504, JSON.stringify(upstreamBody))
    const body = await response.json() as { detail: string }
    assert.match(body.detail, /outcome is unknown/)
    assert.match(body.detail, /do not resubmit/)
    assert.doesNotMatch(body.detail, /safe to retry/)
    assert.equal(response.headers.get("x-workbench-pre-forward"), null)
  }
  const read = await call("GET", "tasks", "EMPLOYEE", 408, {
    upstreamBody: JSON.stringify({ detail: "read timed out upstream-secret-echo-marker" }),
  })
  assert.equal(read.response.status, 408)
  const readBody = await read.response.json() as { detail: string }
  assert.equal(readBody.detail, "AI backend request timed out")
  assert.doesNotMatch(readBody.detail, /upstream-secret-echo-marker/)
  // 425 Too Early = not processed: definitive, passes through.
  const early = await call("POST", "tasks", "OWNER", 425, {
    upstreamBody: JSON.stringify({ detail: "too early" }),
  })
  assert.equal(early.response.status, 425)
})

test("route: scalar JSON 2xx mutation -> 504 outcome-unknown, read -> 502", async () => {
  for (const upstreamBody of ['"ok"', "42", "true"]) {
    const mutation = await call("POST", "tasks", "OWNER", 201, { upstreamBody })
    assert.equal(mutation.response.status, 504, upstreamBody)
    assert.match((await mutation.response.json() as { detail: string }).detail, /outcome is unknown/)
    const read = await call("GET", "tasks", "EMPLOYEE", 200, { upstreamBody })
    assert.equal(read.response.status, 502, upstreamBody)
  }
  // Array 2xx still passes through.
  const ok = await call("GET", "tasks", "EMPLOYEE", 200, { upstreamBody: JSON.stringify([{ id: 1 }]) })
  assert.equal(ok.response.status, 200)
})

test("route: upstream 304 pinned — mutation 504 outcome-unknown, read 502, never success", async () => {
  const mutation = await call("POST", "tasks", "OWNER", 304)
  assert.equal(mutation.response.status, 504)
  assert.match((await mutation.response.json() as { detail: string }).detail, /outcome is unknown/)
  assert.equal(mutation.response.headers.get("location"), null)
  const read = await call("GET", "tasks", "EMPLOYEE", 304)
  assert.equal(read.response.status, 502)
})

test("route: persisted-then-429 mutation -> 504 outcome-unknown; read 429 + Retry-After pass through", async () => {
  // Astra review 6582266082 / GPT 8277552335: no proven pre-side-effect
  // contract for upstream 429, so a post-forward mutation 429 is
  // outcome-unknown regardless of detail, mirroring 408.
  for (const upstreamBody of [
    JSON.stringify({ detail: "rate limited, safe to retry" }),
    JSON.stringify({ detail: "" }),
    "<html>too many requests</html>",
    "",
  ]) {
    const { response } = await call("POST", "tasks/1/execute", "MANAGER", 429, {
      upstreamBody,
      upstreamHeaders: {
        "Content-Type": upstreamBody.startsWith("<") ? "text/html" : "application/json",
        "Retry-After": "30",
      },
    })
    assert.equal(response.status, 504, JSON.stringify(upstreamBody))
    const body = await response.json() as { detail: string }
    assert.match(body.detail, /outcome is unknown/)
    assert.match(body.detail, /do not resubmit/)
    assert.doesNotMatch(body.detail, /safe to retry/)
    assert.equal(response.headers.get("x-workbench-pre-forward"), null)
    // Outcome-unknown 504 must not carry Retry-After wait guidance.
    assert.equal(response.headers.get("retry-after"), null)
  }
  // Read 429 is definitive and retryable: status passes through with
  // the canonical rate-limit detail (upstream body never echoed) and
  // a strictly numeric Retry-After is forwarded for wait messaging.
  const read = await call("GET", "tasks", "EMPLOYEE", 429, {
    upstreamBody: JSON.stringify({ detail: "slow down upstream-secret-echo-marker" }),
    upstreamHeaders: { "Content-Type": "application/json", "Retry-After": "30" },
  })
  assert.equal(read.response.status, 429)
  const readBody = await read.response.json() as { detail: string }
  assert.equal(readBody.detail, "AI backend rate limit reached")
  assert.doesNotMatch(readBody.detail, /upstream-secret-echo-marker/)
  assert.equal(read.response.headers.get("retry-after"), "30")
  // Non-numeric Retry-After is dropped, never copied verbatim.
  const garbage = await call("GET", "tasks", "EMPLOYEE", 429, {
    upstreamBody: JSON.stringify({ detail: "slow down" }),
    upstreamHeaders: { "Content-Type": "application/json", "Retry-After": "soon; x-injected" },
  })
  assert.equal(garbage.response.status, 429)
  assert.equal(garbage.response.headers.get("retry-after"), null)
  // Retry-After is clamped to 1-300s, never forwarded unbounded.
  for (const [upstream, expected] of [["0", "1"], ["999999", "300"]] as const) {
    const clamped = await call("GET", "tasks", "EMPLOYEE", 429, {
      upstreamBody: JSON.stringify({ detail: "slow down" }),
      upstreamHeaders: { "Content-Type": "application/json", "Retry-After": upstream },
    })
    assert.equal(clamped.response.headers.get("retry-after"), expected, upstream)
  }
  // 425 Too Early = not processed: definitive, still passes through.
  const early = await call("POST", "tasks", "OWNER", 425, {
    upstreamBody: JSON.stringify({ detail: "too early" }),
  })
  assert.equal(early.response.status, 425)
})

test("route R89: already-aborted client signal -> 408 pre-forward, upstream never called", async () => {
  const controller = new AbortController()
  controller.abort()
  const { response, upstream } = await call("POST", "tasks", "OWNER", 200, { signal: controller.signal })
  assert.equal(response.status, 408)
  assert.equal(response.headers.get("x-workbench-pre-forward"), "aborted-before-forward")
  assert.match((await response.json() as { detail: string }).detail, /aborted before forwarding/)
  assert.equal(upstream.length, 0)
  // Login-first preserved: logged-out + aborted is still 401, not 408.
  const anon = await call("POST", "tasks", null, 200, { signal: controller.signal })
  assert.equal(anon.response.status, 401)
  assert.equal(anon.upstream.length, 0)
})

test("route R89: proxy aborted-before-forward -> 408 marked pre-forward, never outcome-unknown", async () => {
  const { response } = await call("POST", "tasks", "OWNER", 200, { upstreamError: "aborted-before-forward" })
  assert.equal(response.status, 408)
  assert.equal(response.headers.get("x-workbench-pre-forward"), "aborted-before-forward")
  const body = await response.json() as { detail: string }
  assert.match(body.detail, /aborted before forwarding/)
  assert.doesNotMatch(body.detail, /outcome is unknown|do not resubmit/)
})


/**
 * P2-1 bounded query allowlist (Astra R159/R165): the raw query string
 * must never be forwarded verbatim. Only client-sent parameters cross
 * (tasks.status, memory.query, approvals.status, events/runs.limit),
 * canonically rebuilt; everything else fails closed pre-upstream.
 */
test("route query: allowlisted parameters pass through canonically rebuilt", async () => {
  const cases: Array<[string, string[], string]> = [
    ["tasks?status=running", ["tasks"], "/tasks?status=running"],
    ["tasks?status=waiting_for_approval", ["tasks"], "/tasks?status=waiting_for_approval"],
    ["approvals?status=pending", ["approvals"], "/approvals?status=pending"],
    ["events?limit=100", ["events"], "/events?limit=100"],
    ["runs?limit=1", ["runs"], "/runs?limit=1"],
    ["runs?limit=100", ["runs"], "/runs?limit=100"],
    ["memory?query=hello%20world", ["memory"], "/memory?query=hello%20world"],
    // Encoded separators stay inside the value and are re-encoded.
    ["memory?query=a%26b%3Dc", ["memory"], "/memory?query=a%26b%3Dc"],
    ["tasks", ["tasks"], "/tasks"],
  ]
  for (const [path, segments, upstreamPath] of cases) {
    const { response, upstream } = await call("GET", path, "EMPLOYEE", 200, { segments })
    assert.equal(response.status, 200, path)
    assert.equal(upstream.length, 1, path)
    assert.equal(upstream[0].path, upstreamPath, path)
  }
})

test("route query: unknown/speculative/duplicate/oversized params fail closed pre-upstream", async () => {
  const bad: Array<[string, string[]]> = [
    ["tasks?foo=1", ["tasks"]],
    ["tasks?limit=10", ["tasks"]], // right param, wrong route
    ["artifacts?status=ready", ["artifacts"]], // speculative, no call site
    ["artifacts?limit=10", ["artifacts"]],
    ["memory?memory_type=note", ["memory"]], // speculative, no call site
    ["approvals?status=consumed", ["approvals"]], // backend-only status excluded
    ["approvals?status=Pending", ["approvals"]],
    ["tasks?status=running&status=failed", ["tasks"]], // duplicate
    ["tasks?%73tatus=running", ["tasks"]], // encoded key never aliases
    ["tasks?status", ["tasks"]], // no =
    ["tasks?status=", ["tasks"]], // empty value
    ["tasks?status=running&", ["tasks"]], // empty segment
    ["tasks?status=a=b", ["tasks"]], // raw second =
    ["events?limit=0", ["events"]],
    ["events?limit=101", ["events"]], // GPT ceiling 100 (#50)
    ["runs?limit=1000", ["runs"]],
    ["events?limit=1001", ["events"]],
    ["events?limit=01", ["events"]],
    ["events?limit=-1", ["events"]],
    ["events?limit=1.5", ["events"]],
    ["events?limit=abc", ["events"]],
    ["tasks?status=" + "a".repeat(33), ["tasks"]], // oversized value
    ["memory?query=" + "a".repeat(257), ["memory"]], // oversized value
    ["memory?query=" + "a".repeat(2000), ["memory"]], // oversized raw search
    ["health?x=1", ["health"]], // public route still rejects query
    ["agents?status=running", ["agents"]],
    ["workforce/status?limit=1", ["workforce", "status"]],
  ]
  for (const [path, segments] of bad) {
    const { response, upstream } = await call("GET", path, "OWNER", 200, { segments })
    assert.equal(response.status, 400, path)
    assert.equal(response.headers.get("x-workbench-pre-forward"), "query-not-allowed", path)
    assert.equal(upstream.length, 0, path)
    const body = (await response.json()) as { detail: string }
    assert.equal(body.detail, "Query parameters are not accepted for this AI endpoint", path)
  }
})

test("route query: precedence backend-absent/unknown/method/CSRF before query-400, query before auth", async () => {
  // Backend-absent + bad query -> 404 backend-absent, not 400.
  const absent = await call("POST", "orchestrator/techie/run?x=1", "OWNER", 200, {
    segments: ["orchestrator", "techie", "run"],
  })
  assert.equal(absent.response.status, 404)
  assert.equal(absent.response.headers.get("x-workbench-pre-forward"), "backend-absent-route")
  assert.equal(absent.upstream.length, 0)
  // Unknown path + query -> 404 route-not-allowed.
  const unknown = await call("GET", "nope?x=1", "OWNER", 200, { segments: ["nope"] })
  assert.equal(unknown.response.status, 404)
  assert.equal(unknown.response.headers.get("x-workbench-pre-forward"), "route-not-allowed")
  // Wrong method + query -> 405.
  const method = await call("DELETE", "tasks?status=running", "OWNER", 200, { segments: ["tasks"] })
  assert.equal(method.response.status, 405)
  assert.equal(method.response.headers.get("x-workbench-pre-forward"), "method-not-allowed")
  // Cross-site mutation + query -> CSRF 403 first.
  const csrf = await call("POST", "tasks?status=running", "OWNER", 200, {
    segments: ["tasks"],
    headers: { origin: "https://evil.example" },
  })
  assert.equal(csrf.response.status, 403)
  assert.equal(csrf.response.headers.get("x-workbench-pre-forward"), "csrf-rejected")
  assert.equal(csrf.upstream.length, 0)
  // Query validation precedes auth: logged-out bad query -> 400,
  // logged-out valid query -> 401 login-first, neither reaches upstream.
  const anonBad = await call("GET", "tasks?foo=1", null, 200, { segments: ["tasks"] })
  assert.equal(anonBad.response.status, 400)
  assert.equal(anonBad.upstream.length, 0)
  const anonGood = await call("GET", "tasks?status=running", null, 200, { segments: ["tasks"] })
  assert.equal(anonGood.response.status, 401)
  assert.equal(anonGood.upstream.length, 0)
})

test("route query: mutation+query is definitive pre-forward 400, outcome rules unchanged", async () => {
  // No mutation shape accepts query parameters; rejection is marked
  // pre-forward (never outcome-unknown, never approver token).
  const mut = await call("POST", "tasks?status=running", "MANAGER", 200, { segments: ["tasks"] })
  assert.equal(mut.response.status, 400)
  assert.equal(mut.response.headers.get("x-workbench-pre-forward"), "query-not-allowed")
  assert.equal(mut.upstream.length, 0)
  // Approval decision keeps its exact no-query 400 before auth/role.
  const decision = await call("POST", "approvals/1/approve?x=1", "MANAGER", 200, {
    segments: ["approvals", "1", "approve"],
  })
  assert.equal(decision.response.status, 400)
  assert.deepEqual(await decision.response.json(), {
    detail: "Approval decision route does not accept a query string",
  })
  assert.equal(decision.upstream.length, 0)
  // Mutation without query still forwards and 5xx stays outcome-unknown.
  const forwarded = await call("POST", "tasks", "MANAGER", 500, { segments: ["tasks"] })
  assert.equal(forwarded.response.status, 504)
  assert.equal(forwarded.upstream.length, 1)
})

test("validateProxyQuery unit: malformed encodings, control/bidi, raw non-ASCII rejected", () => {
  const bad: Array<[string, string, string]> = [
    ["GET", "memory", "?query=a%00b"], // NUL
    ["GET", "memory", "?query=a%1fb"], // C0 control
    ["GET", "memory", "?query=a%c2%85b"], // C1 control U+0085
    ["GET", "memory", "?query=a%e2%80%aeb"], // bidi override U+202E
    ["GET", "memory", "?query=a%e2%81%a6b"], // bidi isolate U+2066
    ["GET", "memory", "?query=%20%20"], // whitespace-only
    ["GET", "memory", "?query=a+b"], // raw plus ambiguous
    ["GET", "memory", "?query=a%zz"], // malformed escape
    ["GET", "memory", "?query=a%"], // truncated escape
    ["GET", "memory", "?query=%ff%fe"], // invalid UTF-8
    ["GET", "memory", "?query=caf\u00e9"], // raw non-ASCII
    ["GET", "memory", "?query=a b"], // raw space
    ["GET", "memory", "?query=a#b"], // fragment marker
    ["GET", "tasks", "?"], // empty query
    ["GET", "tasks", "status=running"], // missing ?
    ["POST", "tasks", "?status=running"], // mutation shape, no query
    ["GET", "tasks/1", "?status=running"], // detail shape, no query
    ["GET", "approvals/1/approve", "?x=1"],
  ]
  for (const [method, path, search] of bad) {
    assert.deepEqual(validateProxyQuery(method, path, search), { ok: false }, search)
  }
  // Percent-encoded non-ASCII search text is legitimate and rebuilds.
  assert.deepEqual(validateProxyQuery("GET", "memory", "?query=caf%C3%A9"), {
    ok: true,
    search: "?query=caf%C3%A9",
  })
  assert.deepEqual(validateProxyQuery("GET", "health", ""), { ok: true, search: "" })
})

test("route: definite upstream 4xx keeps status, body canonicalised never echoed", async () => {
  // Buchiki/Astra residual: upstream 4xx bodies were forwarded
  // verbatim, so an upstream detail echoing request data or
  // internal diagnostics reached the browser. Status semantics
  // clients rely on are preserved; only the body is replaced.
  const marker = "upstream-secret-echo-marker"
  const cases: Array<["GET" | "POST", string, string, number, string]> = [
    ["GET", "tasks", "EMPLOYEE", 400, "AI backend rejected the request as invalid"],
    ["GET", "tasks", "EMPLOYEE", 403, "AI backend refused this request"],
    ["GET", "tasks", "EMPLOYEE", 404, "AI backend resource was not found"],
    ["GET", "tasks", "EMPLOYEE", 409, "AI backend reported a conflict with the current state"],
    ["GET", "tasks", "EMPLOYEE", 422, "AI backend could not validate the request"],
    ["POST", "tasks", "MANAGER", 400, "AI backend rejected the request as invalid"],
    ["POST", "tasks", "MANAGER", 403, "AI backend refused this request"],
    ["POST", "tasks", "MANAGER", 404, "AI backend resource was not found"],
    ["POST", "tasks", "MANAGER", 409, "AI backend reported a conflict with the current state"],
    ["POST", "tasks", "MANAGER", 422, "AI backend could not validate the request"],
    ["POST", "tasks", "MANAGER", 425, "AI backend was not ready to process the request"],
    ["GET", "tasks", "EMPLOYEE", 418, "AI backend returned 418"],
  ]
  for (const [method, path, role, status, detail] of cases) {
    const { response } = await call(method, path, role as never, status, {
      upstreamBody: JSON.stringify({ detail: marker, extra: marker }),
    })
    assert.equal(response.status, status, `${method} ${status}`)
    assert.deepEqual(await response.json(), { detail }, `${method} ${status}`)
    assert.equal(response.headers.get("x-workbench-pre-forward"), null, `${method} ${status}`)
    assert.equal(response.headers.get("retry-after"), null, `${method} ${status}`)
  }
  // Scalar / invalid / empty / nested-detail JSON 4xx bodies are
  // replaced the same way, status preserved (not 502/504).
  for (const [method, status, upstreamBody] of [
    ["POST", 422, JSON.stringify(marker)],
    ["GET", 404, "not json{"],
    ["GET", 409, ""],
    ["POST", 409, JSON.stringify({ detail: { nested: marker } })],
  ] as const) {
    const { response } = await call(method, "tasks", "MANAGER", status, { upstreamBody })
    assert.equal(response.status, status, upstreamBody)
    const text = await response.text()
    assert.doesNotMatch(text, new RegExp(marker))
    assert.equal(typeof (JSON.parse(text) as { detail: unknown }).detail, "string")
  }
  // Workbench-generated diagnostics are preserved exactly: session
  // 401 pre-upstream and backend-absent 404 are not upstream bodies.
  const anon = await call("GET", "tasks", null, 200)
  assert.equal(anon.response.status, 401)
  assert.deepEqual(await anon.response.json(), { detail: "Authentication required" })
  const absent = await call("GET", "orchestrator/catalog", "OWNER", 200)
  assert.equal(absent.response.status, 404)
  assert.deepEqual(await absent.response.json(), {
    detail: "This AI endpoint is not available on the deployed backend",
  })
})

test("client classifier: outcomeUnknown distinguishes ambiguous mutation from definite/read", async () => {
  // Method-blindness residual: AiApiError carried only status, so a
  // status-only classifier could not tell a read 504/0 (safe to
  // retry) from an ambiguous mutation 504/0 (never blind-retry),
  // nor definite mutation 409/425 from ambiguous ones.
  const originalFetch = globalThis.fetch
  const stub = (status: number, body: string, headers: Record<string, string> = {}) => {
    globalThis.fetch = (async () =>
      new Response(body, { status, headers: { "Content-Type": "application/json", ...headers } })) as never
  }
  const capture = async (run: () => Promise<unknown>): Promise<AiApiError> => {
    try { await run() } catch (error) {
      assert.ok(error instanceof AiApiError, String(error))
      return error
    }
    throw new Error("expected AiApiError")
  }
  try {
    // Ambiguous mutation: 5xx/408/429 -> 504 outcome-unknown, flagged.
    for (const status of [500, 408, 429]) {
      stub(status, JSON.stringify({ detail: "safe to retry" }))
      const error = await capture(() => aiClient.createTask({ title: "t" } as never))
      assert.equal(error.status, 504, String(status))
      assert.equal(error.outcomeUnknown, true, String(status))
      assert.doesNotMatch(error.message, /safe to retry/)
    }
    // Definite mutation 4xx keep status and are NOT outcome-unknown.
    for (const status of [400, 403, 404, 409, 422, 425]) {
      stub(status, JSON.stringify({ detail: `canonical ${status}` }))
      const error = await capture(() => aiClient.createTask({ title: "t" } as never))
      assert.equal(error.status, status, String(status))
      assert.equal(error.outcomeUnknown, false, String(status))
    }
    // Marked pre-forward mutation 503 keeps diagnostic, not unknown.
    stub(503, JSON.stringify({ detail: "config diagnostic" }), { "X-Workbench-Pre-Forward": "backend-config" })
    const preForward = await capture(() => aiClient.createTask({ title: "t" } as never))
    assert.equal(preForward.status, 503)
    assert.equal(preForward.outcomeUnknown, false)
    assert.match(preForward.message, /config diagnostic/)
    // Reads sharing ambiguous statuses are never outcome-unknown:
    // read 408/429 keep status (+Retry-After text), read 500 keeps 500.
    stub(408, JSON.stringify({ detail: "AI backend request timed out" }))
    const read408 = await capture(() => aiClient.getTasks())
    assert.equal(read408.status, 408); assert.equal(read408.outcomeUnknown, false)
    stub(429, JSON.stringify({ detail: "AI backend rate limit reached" }), { "Retry-After": "30" })
    const read429 = await capture(() => aiClient.getTasks())
    assert.equal(read429.status, 429); assert.equal(read429.outcomeUnknown, false)
    assert.match(read429.message, /retry after 30s/)
    stub(500, JSON.stringify({ detail: "server detail" }))
    const read500 = await capture(() => aiClient.getTasks())
    assert.equal(read500.status, 500); assert.equal(read500.outcomeUnknown, false)
    // Network failure: mutation status 0 flagged, read status 0 not.
    globalThis.fetch = (async () => { throw new TypeError("network down") }) as never
    const mutationNet = await capture(() => aiClient.createTask({ title: "t" } as never))
    assert.equal(mutationNet.status, 0); assert.equal(mutationNet.outcomeUnknown, true)
    const readNet = await capture(() => aiClient.getTasks())
    assert.equal(readNet.status, 0); assert.equal(readNet.outcomeUnknown, false)
    // Scalar 2xx: mutation flagged, read not.
    stub(201, JSON.stringify("ok"))
    const scalarMutation = await capture(() => aiClient.createTask({ title: "t" } as never))
    assert.equal(scalarMutation.status, 504); assert.equal(scalarMutation.outcomeUnknown, true)
    stub(200, JSON.stringify("ok"))
    const scalarRead = await capture(() => aiClient.getTasks())
    assert.equal(scalarRead.status, 502); assert.equal(scalarRead.outcomeUnknown, false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("route: read 5xx keeps status, body canonicalised never echoed", async () => {
  const marker = "upstream-secret-echo-marker"
  const cases: Array<[number, string]> = [
    [500, "AI backend encountered an internal error"],
    [502, "AI backend gateway error"],
    [503, "AI backend is unavailable"],
    [504, "AI backend gateway timed out"],
    [507, "AI backend returned 507"],
  ]
  for (const [status, detail] of cases) {
    const { response } = await call("GET", "tasks", "EMPLOYEE", status, {
      upstreamBody: JSON.stringify({ detail: marker, extra: marker }),
    })
    assert.equal(response.status, status, String(status))
    assert.deepEqual(await response.json(), { detail }, String(status))
    assert.equal(response.headers.get("x-workbench-pre-forward"), null, String(status))
  }
  // Scalar / invalid / empty / nested-detail JSON read-5xx bodies are
  // replaced the same way, status preserved.
  for (const upstreamBody of [JSON.stringify(marker), "not json{", "", JSON.stringify({ detail: { nested: marker } })]) {
    const { response } = await call("GET", "tasks", "EMPLOYEE", 500, { upstreamBody })
    assert.equal(response.status, 500, upstreamBody)
    const text = await response.text()
    assert.doesNotMatch(text, new RegExp(marker))
    assert.deepEqual(JSON.parse(text), { detail: "AI backend encountered an internal error" })
  }
  // Public unauthenticated health 5xx is canonicalised too.
  const health = await call("GET", "health", null, 503, {
    upstreamBody: JSON.stringify({ detail: marker }),
  })
  assert.equal(health.response.status, 503)
  assert.deepEqual(await health.response.json(), { detail: "AI backend is unavailable" })
  // Exact-match two canonical backend-config 503 details only: sole
  // field preserved, extra fields dropped; near-miss/case variants
  // and the same detail at another status are canonicalised.
  for (const detail of ["API principal token configuration is invalid", "API authentication is not configured"]) {
    const { response } = await call("GET", "tasks", "EMPLOYEE", 503, {
      upstreamBody: JSON.stringify({ detail, extra: marker }),
    })
    assert.equal(response.status, 503, detail)
    assert.deepEqual(await response.json(), { detail }, detail)
  }
  for (const [status, detail] of [
    [503, "api principal token configuration is invalid"],
    [503, "API principal token configuration is invalid "],
    [500, "API principal token configuration is invalid"],
  ] as const) {
    const { response } = await call("GET", "tasks", "EMPLOYEE", status, {
      upstreamBody: JSON.stringify({ detail }),
    })
    assert.equal(response.status, status, detail)
    const body = await response.json() as { detail: string }
    assert.notEqual(body.detail, detail)
  }
})

test("classifier: outcomeUnknown flag is authoritative for consumers", () => {
  // Ambiguous mutation: flag true wins over any status/detail, copy
  // is check-before-retry, never a blind-retry invite.
  for (const status of [504, 0, 503, 429]) {
    const failure = classifyBackendFailure(status, "safe to retry, try again shortly", true)
    assert.equal(failure.kind, "outcome-unknown", String(status))
    assert.match(failure.message, /do not resubmit blindly/)
    assert.doesNotMatch(failure.message, /try again shortly/)
  }
  // Definite/read: flag false cannot be spoofed into outcome-unknown
  // by a canonical-prefix detail.
  const spoof = "AI Workforce backend outcome is unknown — check the persisted state"
  assert.equal(classifyBackendFailure(409, spoof, false).kind, "unknown")
  assert.equal(classifyBackendFailure(504, spoof, false).kind, "timeout")
  assert.equal(classifyBackendFailure(429, spoof, false).kind, "rate-limited")
  // Legacy callers without the flag keep the detail-prefix path.
  assert.equal(classifyBackendFailure(504, spoof).kind, "outcome-unknown")
  // Exact canonical backend-config 503 still classifies as config.
  assert.equal(
    classifyBackendFailure(503, "API principal token configuration is invalid", false).kind,
    "backend-config",
  )
})

test("client false-success: scalar/null/invalid/wrong-shape 2xx never success (R225)", async () => {
  const originalFetch = globalThis.fetch
  const seenInits: Array<Record<string, unknown>> = []
  const stub = (status: number, body: string | null) => {
    globalThis.fetch = (async (_url: unknown, init: Record<string, unknown>) => {
      seenInits.push(init)
      return new Response(body, { status, headers: { "Content-Type": "application/json" } })
    }) as never
  }
  const capture = async (run: () => Promise<unknown>): Promise<AiApiError> => {
    try { await run() } catch (error) {
      assert.ok(error instanceof AiApiError, String(error))
      return error
    }
    throw new Error("expected AiApiError")
  }
  try {
    // Every non-object 2xx body on a mutation is outcome-unknown,
    // never a success notice: null, scalars, invalid JSON, empty,
    // and an array where a record was expected.
    for (const body of ["null", "\"ok\"", "42", "true", "not json{", "", "[]"]) {
      stub(201, body)
      const error = await capture(() => aiClient.createTask({ title: "t" } as never))
      assert.equal(error.status, 504, body)
      assert.equal(error.outcomeUnknown, true, body)
    }
    // Same bodies on a read are a plain error, not outcome-unknown;
    // an object where a list was expected is likewise rejected.
    for (const body of ["null", "\"ok\"", "42", "true", "not json{", "", "{}"]) {
      stub(200, body)
      const error = await capture(() => aiClient.getTasks())
      assert.equal(error.status, 502, body)
      assert.equal(error.outcomeUnknown, false, body)
    }
    // Positive controls: well-shaped bodies still succeed, and every
    // request rejects redirects instead of following an auth bounce.
    stub(201, JSON.stringify({ task_id: "t1", status: "pending" }))
    assert.deepEqual(await aiClient.createTask({ title: "t" } as never), { task_id: "t1", status: "pending" })
    stub(200, JSON.stringify([{ task_id: "t1" }]))
    assert.deepEqual(await aiClient.getTasks(), [{ task_id: "t1" }])
    assert.ok(seenInits.length > 0)
    for (const init of seenInits) assert.equal(init.redirect, "error")
    // 304 is a contract violation (no conditional headers are sent):
    // mutation outcome-unknown, read unavailable, never success.
    stub(304, null)
    const mutation304 = await capture(() => aiClient.createTask({ title: "t" } as never))
    assert.equal(mutation304.status, 504); assert.equal(mutation304.outcomeUnknown, true)
    stub(304, null)
    const read304 = await capture(() => aiClient.getTasks())
    assert.equal(read304.status, 502); assert.equal(read304.outcomeUnknown, false)
    // 204/205: a list read is an empty list, never typed null; a
    // record mutation with no identifying fields is outcome-unknown
    // (Astra #54 P2), never a synthesised {} success.
    for (const status of [204, 205]) {
      stub(status, null)
      const noContent = await capture(() => aiClient.createTask({ title: "t" } as never))
      assert.equal(noContent.status, 504); assert.equal(noContent.outcomeUnknown, true)
      stub(status, null)
      assert.deepEqual(await aiClient.getTasks(), [])
    }
    // Oversize body (>1MiB mutation cap) is not a success either.
    stub(201, JSON.stringify({ pad: "x".repeat(1024 * 1024) }))
    const oversize = await capture(() => aiClient.createTask({ title: "t" } as never))
    assert.equal(oversize.status, 504); assert.equal(oversize.outcomeUnknown, true)
    // Agents list shape is validated positively.
    stub(200, JSON.stringify({ agents: "nope" }))
    const agentsBad = await capture(() => aiClient.getAgents())
    assert.equal(agentsBad.status, 502); assert.equal(agentsBad.outcomeUnknown, false)
    stub(200, JSON.stringify({ agents: [{ name: 7 }] }))
    const agentsBadName = await capture(() => aiClient.getAgents())
    assert.equal(agentsBadName.status, 502)
    // Query limit ceiling: no caller can emit limit > 100.
    const urls: string[] = []
    globalThis.fetch = (async (url: string) => {
      urls.push(url)
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } })
    }) as never
    await aiClient.getRuns(10_000)
    await aiClient.getEvents(0)
    assert.deepEqual(urls, ["/api/ai/runs?limit=100", "/api/ai/events?limit=100"])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("client abort pin: pre-send definite, post-send mutation outcome-unknown", async () => {
  const originalFetch = globalThis.fetch
  const capture = async (run: () => Promise<unknown>): Promise<AiApiError> => {
    try { await run() } catch (error) {
      assert.ok(error instanceof AiApiError, String(error))
      return error
    }
    throw new Error("expected AiApiError")
  }
  try {
    // Pre-send: caller signal already aborted -> fetch is never
    // invoked, 408, outcomeUnknown false for mutation and read alike
    // (definitively not persisted; also not a safe-retry invite).
    let fetchCalls = 0
    globalThis.fetch = (async () => { fetchCalls += 1; throw new Error("must not be called") }) as never
    const preAborted = new AbortController()
    preAborted.abort()
    const preMutation = await capture(() =>
      requestAiJson("/tasks", { method: "POST", body: "{}", signal: preAborted.signal }, 5_000))
    assert.equal(preMutation.status, 408); assert.equal(preMutation.outcomeUnknown, false)
    const preRead = await capture(() =>
      requestAiJson("/tasks", { signal: preAborted.signal }, 5_000, "array"))
    assert.equal(preRead.status, 408); assert.equal(preRead.outcomeUnknown, false)
    assert.equal(fetchCalls, 0)
    // Post-send caller abort: fetch was dispatched and then aborted,
    // so a mutation may already be persisted (504 outcome-unknown)
    // while a read is a plain timeout.
    const hangUntilAbort = (_url: unknown, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")), { once: true })
      })
    globalThis.fetch = hangUntilAbort as never
    const postMutationController = new AbortController()
    const postMutationPromise = capture(() =>
      requestAiJson("/tasks", { method: "POST", body: "{}", signal: postMutationController.signal }, 60_000))
    postMutationController.abort()
    const postMutation = await postMutationPromise
    assert.equal(postMutation.status, 504); assert.equal(postMutation.outcomeUnknown, true)
    const postReadController = new AbortController()
    const postReadPromise = capture(() =>
      requestAiJson("/tasks", { signal: postReadController.signal }, 60_000, "array"))
    postReadController.abort()
    const postRead = await postReadPromise
    assert.equal(postRead.status, 504); assert.equal(postRead.outcomeUnknown, false)
    // Post-send deadline timeout (no caller signal): same split.
    const timeoutMutation = await capture(() =>
      requestAiJson("/tasks", { method: "POST", body: "{}" }, 20))
    assert.equal(timeoutMutation.status, 504); assert.equal(timeoutMutation.outcomeUnknown, true)
    const timeoutRead = await capture(() => requestAiJson("/tasks", {}, 20, "array"))
    assert.equal(timeoutRead.status, 504); assert.equal(timeoutRead.outcomeUnknown, false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("mutation latch: double dispatch blocked, outcome-unknown held until reconcile", async () => {
  const latch = new MutationLatch()
  const token = latch.acquire(TEST_PRINCIPAL)
  assert.ok(token)
  assert.equal(latch.acquire(TEST_PRINCIPAL), null) // double-click, same tick
  // Tokenless/foreign settle cannot release a live dispatch, and
  // there is no public reconcile() to unlock it either.
  assert.equal(latch.settleDefinite(), false)
  assert.equal(latch.settleOutcomeUnknown({ generation: token.generation }), false)
  assert.equal(latch.inFlight, true)
  assert.equal(latch.acquire(TEST_PRINCIPAL), null)
  assert.equal(latch.settleDefinite(token), true)
  const second = latch.acquire(TEST_PRINCIPAL)
  assert.ok(second)
  assert.equal(latch.settleOutcomeUnknown(second), true)
  assert.equal(latch.blocked, true)
  assert.equal(latch.acquire(TEST_PRINCIPAL), null) // no blind retry
  // Only generation-bound refresh evidence clears the unknown hold.
  assert.equal(await reconcileAfterRefresh(latch, async () => true, { principalId: TEST_PRINCIPAL }), true)
  assert.equal(latch.blocked, false)
  const third = latch.acquire(TEST_PRINCIPAL)
  assert.ok(third)
  assert.equal(latch.settleDefinite(third), true)
})

test("techie client: redirect rejected, 304/204/205 outcome unconfirmed", async () => {
  const seenInits: Array<Record<string, unknown>> = []
  for (const status of [304, 204, 205]) {
    await assert.rejects(
      submitTechieObjective("objective", {
        fetchImpl: (async (_url: string, init: Record<string, unknown>) => {
          seenInits.push(init)
          return { ok: status < 300, status, headers: { get: () => null }, json: async () => null }
        }) as never,
      }),
      (error: unknown) =>
        error instanceof TechieSubmitError && error.kind === "outcome_unconfirmed"
        && error.status === status,
      String(status),
    )
  }
  assert.equal(seenInits.length, 3)
  for (const init of seenInits) assert.equal(init.redirect, "error")
  // Scalar 2xx stays fail-closed (unknown, never success).
  const scalar = await submitTechieObjective("objective", {
    fetchImpl: (async () => ({
      ok: true, status: 200, headers: { get: () => null }, json: async () => "ok",
    })) as never,
  })
  assert.equal(scalar.status, "unknown")
  assert.equal(scalar.actionPerformed, false)
})


test("latch reconcile: clears only after successful refresh, held during it", async () => {
  const latch = new MutationLatch()
  const token = latch.acquire(TEST_PRINCIPAL)
  assert.ok(token)
  assert.equal(latch.settleOutcomeUnknown(token), true)
  // Failed refresh keeps the latch.
  assert.equal(await reconcileAfterRefresh(latch, async () => false, { principalId: TEST_PRINCIPAL }), false)
  assert.equal(latch.outcomeUnknown, true)
  // Throwing refresh keeps the latch.
  assert.equal(await reconcileAfterRefresh(latch, async () => { throw new Error("down") }, { principalId: TEST_PRINCIPAL }), false)
  assert.equal(latch.outcomeUnknown, true)
  // Partial refresh (resolves false) keeps the latch; dispatch
  // attempted while the refresh is in flight is still refused.
  let dispatchDuringRefresh: unknown = "unset"
  assert.equal(await reconcileAfterRefresh(latch, async () => {
    dispatchDuringRefresh = latch.acquire(TEST_PRINCIPAL)
    return false
  }, { principalId: TEST_PRINCIPAL }), false)
  assert.equal(dispatchDuringRefresh, null)
  assert.equal(latch.outcomeUnknown, true)
  // Successful reconciliation clears it; dispatch resumes.
  assert.equal(await reconcileAfterRefresh(latch, async () => true, { principalId: TEST_PRINCIPAL }), true)
  assert.equal(latch.blocked, false)
  const reacquired = latch.acquire(TEST_PRINCIPAL)
  assert.ok(reacquired)
  // Reconcile during a dispatch never unlocks it.
  assert.equal(await reconcileAfterRefresh(latch, async () => true, { principalId: TEST_PRINCIPAL }), false)
  assert.equal(latch.inFlight, true)
  assert.equal(latch.settleDefinite(reacquired), true)
})

test("latch dispatch: action runs once, outcome-unknown blocks redispatch", async () => {
  const latch = new MutationLatch()
  let calls = 0
  const slow = async () => { calls += 1; await new Promise((r) => setTimeout(r, 10)); return calls }
  const [first, second] = await Promise.all([
    dispatchWithLatch(latch, slow, () => true, { principalId: TEST_PRINCIPAL }),
    dispatchWithLatch(latch, slow, () => true, { principalId: TEST_PRINCIPAL }),
  ])
  assert.equal(calls, 1)
  assert.equal(first.dispatched, true)
  assert.deepEqual(second, { dispatched: false, reason: "in-flight" })
  // Outcome-unknown settle: further dispatch never invokes action.
  await assert.rejects(dispatchWithLatch(latch, async () => {
    calls += 1; throw new Error("ambiguous")
  }, () => true, { principalId: TEST_PRINCIPAL }))
  const blocked = await dispatchWithLatch(latch, slow, () => true, { principalId: TEST_PRINCIPAL })
  assert.deepEqual(blocked, { dispatched: false, reason: "outcome-unknown" })
  assert.equal(calls, 2)
  // Definite settle releases.
  assert.equal(await reconcileAfterRefresh(latch, async () => true, { principalId: TEST_PRINCIPAL }), true)
  await assert.rejects(dispatchWithLatch(latch, async () => { throw new Error("definite") }, () => false, { principalId: TEST_PRINCIPAL }))
  assert.equal(latch.blocked, false)
})

test("mutation identifying fields: {} / {error} / wrong-id 2xx never success", async () => {
  const originalFetch = globalThis.fetch
  const stub = (status: number, body: unknown) => {
    globalThis.fetch = (async () => new Response(
      body === null ? null : JSON.stringify(body),
      { status, headers: { "Content-Type": "application/json" } },
    )) as never
  }
  const capture = async (run: () => Promise<unknown>): Promise<AiApiError> => {
    try { await run() } catch (error) {
      assert.ok(error instanceof AiApiError, String(error))
      return error
    }
    throw new Error("expected AiApiError")
  }
  try {
    const badMutations: Array<() => Promise<unknown>> = [
      () => aiClient.decideApproval(7, "approve"),
      () => aiClient.createMemory({ memory_key: "k", content: "c", memory_type: "company" }),
      () => aiClient.deleteMemory(3),
      () => aiClient.runObjective("goal"),
      () => aiClient.resumeWorkflow("wf1"),
      () => aiClient.createCeoTask({ goal: "g" }),
    ]
    for (const body of [{}, { error: "nope" }, { deleted: true, id: 999 }]) {
      for (const run of badMutations) {
        stub(200, body)
        const error = await capture(run)
        assert.equal(error.status, 504, JSON.stringify(body))
        assert.equal(error.outcomeUnknown, true, JSON.stringify(body))
      }
    }
    // Wrong-id records are outcome-unknown for id-bound wrappers.
    stub(200, { id: 999, status: "approved" })
    assert.equal((await capture(() => aiClient.decideApproval(7, "approve"))).outcomeUnknown, true)
    stub(200, { id: 999, memory_key: "k" })
    assert.equal((await capture(() => aiClient.updateMemory(1, { content: "c" }))).outcomeUnknown, true)
    // Positive controls with identifying fields succeed.
    stub(200, { id: 7, status: "approved" })
    assert.equal((await aiClient.decideApproval(7, "approve")).status, "approved")
    stub(201, { id: 1, memory_key: "k" })
    assert.equal((await aiClient.createMemory({ memory_key: "k", content: "c", memory_type: "company" })).id, 1)
    stub(200, { deleted: true, id: 3 })
    assert.equal((await aiClient.deleteMemory(3)).deleted, true)
    stub(200, { status: "completed", workflow_id: "wf1" })
    assert.equal((await aiClient.runObjective("goal")).status, "completed")
    // Empty agent name / detail mismatch never merge or cache.
    stub(200, { agents: [{ name: "" }] })
    assert.equal((await capture(() => aiClient.getAgents())).status, 502)
  } finally {
    globalThis.fetch = originalFetch
  }
})
