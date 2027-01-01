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
  // Read 5xx still passes through for config/server classification.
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
    upstreamBody: JSON.stringify({ detail: "read timed out" }),
  })
  assert.equal(read.response.status, 408)
  assert.match((await read.response.json() as { detail: string }).detail, /read timed out/)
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
  // Read 429 is definitive and retryable: status/detail pass through and
  // a strictly numeric Retry-After is forwarded for wait messaging.
  const read = await call("GET", "tasks", "EMPLOYEE", 429, {
    upstreamBody: JSON.stringify({ detail: "slow down" }),
    upstreamHeaders: { "Content-Type": "application/json", "Retry-After": "30" },
  })
  assert.equal(read.response.status, 429)
  assert.match((await read.response.json() as { detail: string }).detail, /slow down/)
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
