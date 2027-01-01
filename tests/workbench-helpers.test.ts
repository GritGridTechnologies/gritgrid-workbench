import assert from "node:assert/strict"
import test from "node:test"
import {
  backendHealthIsOk,
  canDecideApproval,
  canMutate,
  classifyBackendFailure,
  isApprovalDecisionRequest,
  mergeApprovalLists,
  normalizeBackendBaseUrl,
  proxyAuthRoles,
  safeNextPath,
  selectBackendTokenKind,
  workforceStatusIsValid,
} from "../lib/workbench-helpers.ts"

test("safeNextPath accepts internal paths only", () => {
  assert.equal(safeNextPath("/"), "/")
  assert.equal(safeNextPath("/tasks/42?x=1"), "/tasks/42?x=1")
  for (const bad of [null, undefined, "", "https://evil.example", "//evil.example", "/\\evil", "javascript:alert(1)", "/\n/evil"]) {
    assert.equal(safeNextPath(bad), "/", String(bad))
  }
})

test("mutation and approval-decision roles (B3: OWNER-only decisions)", () => {
  assert.equal(canMutate("OWNER"), true)
  assert.equal(canMutate("MANAGER"), true)
  assert.equal(canMutate("EMPLOYEE"), false)
  assert.equal(canMutate(null), false)
  assert.equal(canDecideApproval("OWNER"), true)
  assert.equal(canDecideApproval("MANAGER"), false)
  assert.equal(canDecideApproval("EMPLOYEE"), false)
  assert.equal(canDecideApproval(undefined), false)
})

test("approver token is selected only for exact decision POST routes", () => {
  assert.equal(selectBackendTokenKind("POST", "approvals/12/approve"), "approver")
  // Public health carries no credential at all.
  assert.equal(selectBackendTokenKind("GET", "health"), "none")
  assert.equal(selectBackendTokenKind("get", "health"), "none")
  assert.equal(selectBackendTokenKind("GET", "health/extra"), "general")
  assert.equal(selectBackendTokenKind("POST", "approvals/12/reject"), "approver")
  const general: Array<[string, string]> = [
    ["GET", "approvals/12/approve"],
    ["PUT", "approvals/12/approve"],
    ["DELETE", "approvals/12/reject"],
    ["POST", "approvals"],
    ["POST", "approvals/12"],
    ["POST", "approvals/12/approve/"],
    ["POST", "approvals/12/approve/extra"],
    ["POST", "approvals/12/approve?x=1"],
    ["POST", "approvals/abc/approve"],
    ["POST", "approvals%2F12%2Fapprove"],
    ["POST", "tasks/12/approve"],
    ["POST", "health"],
  ]
  for (const [method, path] of general) {
    assert.equal(isApprovalDecisionRequest(method, path), false, `${method} ${path}`)
    assert.equal(selectBackendTokenKind(method, path), "general", `${method} ${path}`)
  }
})

test("backend base URL normalisation", () => {
  assert.equal(normalizeBackendBaseUrl("http://127.0.0.1:8000"), "http://127.0.0.1:8000")
  assert.equal(normalizeBackendBaseUrl("https://api.example.com/"), "https://api.example.com")
  assert.equal(normalizeBackendBaseUrl("https://api.example.com/api"), "https://api.example.com")
  assert.equal(normalizeBackendBaseUrl("https://api.example.com/api///"), "https://api.example.com")
  assert.equal(normalizeBackendBaseUrl(" https://api.example.com/base/ "), "https://api.example.com/base")
  for (const bad of [null, undefined, "", "not a url", "ftp://x.example", "https://user:pass@x.example", "https://x.example/?q=1"]) {
    assert.equal(normalizeBackendBaseUrl(bad), null, String(bad))
  }
})

test("failure classification never labels auth/config/contract as downtime", () => {
  assert.equal(classifyBackendFailure(401).kind, "session")
  assert.equal(classifyBackendFailure(403).kind, "forbidden")
  assert.equal(
    classifyBackendFailure(502, "AI backend authentication failed; check GRITGRID_AI_API_TOKEN").kind,
    "backend-auth",
  )
  assert.equal(classifyBackendFailure(503, "GRITGRID_AI_API_URL is not configured").kind, "config")
  // Production banner regression (2026-12-22): backend fails closed with
  // 503 "API principal token configuration is invalid" when
  // API_PRINCIPAL_TOKENS is malformed/duplicated/equal to the shared
  // token. Health (public) still passes, so this must classify as a
  // distinct config failure, not downtime or token mismatch.
  const principal = classifyBackendFailure(503, "API principal token configuration is invalid")
  assert.equal(principal.kind, "backend-config")
  assert.match(principal.message, /API_PRINCIPAL_TOKENS/)
  assert.match(principal.message, /API_AUTH_TOKEN/)
  assert.match(principal.message, /Workbench environment variables cannot fix this/)
  assert.equal(
    classifyBackendFailure(503, "API authentication is not configured").kind,
    "backend-config",
  )
  // PR #11 source classification: Workbench-side names blame Workbench.
  const urlConfig = classifyBackendFailure(503, "GRITGRID_AI_API_URL is not configured or is invalid")
  assert.equal(urlConfig.kind, "config")
  assert.match(urlConfig.message, /GRITGRID_AI_API_URL/)
  assert.match(urlConfig.message, /not the backend/)
  const approverConfig = classifyBackendFailure(
    503,
    "GRITGRID_AI_APPROVER_TOKEN is not configured; approval decisions are unavailable",
  )
  assert.equal(approverConfig.kind, "config")
  assert.match(approverConfig.message, /GRITGRID_AI_APPROVER_TOKEN/)
  const generalConfig = classifyBackendFailure(
    503,
    "GRITGRID_AI_API_TOKEN is not configured; protected backend requests are unavailable",
  )
  assert.equal(generalConfig.kind, "config")
  assert.match(generalConfig.message, /GRITGRID_AI_API_TOKEN/)
  assert.match(generalConfig.message, /API_AUTH_TOKEN/)
  // Approval-decision upstream 403 diagnostic (proxy 502) classifies as
  // backend-auth naming both sides, never downtime/session.
  const decisionAuth = classifyBackendFailure(
    502,
    "AI backend authentication failed for approval decision (upstream 403); check GRITGRID_AI_APPROVER_TOKEN matches the workbench-approver principal in backend API_PRINCIPAL_TOKENS",
  )
  assert.equal(decisionAuth.kind, "backend-auth")
  assert.match(decisionAuth.message, /GRITGRID_AI_APPROVER_TOKEN/)
  assert.match(decisionAuth.message, /API_PRINCIPAL_TOKENS/)
  assert.equal(classifyBackendFailure(404).kind, "contract")
  assert.equal(classifyBackendFailure(504).kind, "timeout")
  assert.equal(classifyBackendFailure(502, "AI Workforce backend is unavailable").kind, "unreachable")
  assert.equal(classifyBackendFailure(503, "AI Workforce backend is unavailable").kind, "unreachable")
  assert.equal(classifyBackendFailure(500).kind, "server")
  assert.match(classifyBackendFailure(502, "AI backend authentication failed; check GRITGRID_AI_API_TOKEN").message, /not downtime/)
})

import { readFileSync } from "node:fs"
import { aiClient, AiApiError, BackendAbortedBeforeForwardError, BackendConfigError, BackendOutcomeUnknownError, MUTATION_REQUEST_TIMEOUT_MS, proxyAiRequest, REQUEST_TIMEOUT_MS } from "../lib/ai/client.ts"

test("B4 contract: caller uses /workforce/status, never /workforce/metrics", async () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")
  const client = read("../lib/ai/client.ts")
  const route = read("../app/api/ai/[...path]/route.ts")
  const dashboard = read("../components/workbench/workforce-dashboard.tsx")
  const allowlist = read("../lib/ceo-centre.ts")
  // Behaviour, not source shape: the wrapper actually requests the
  // canonical path through the shared requestAiJson seam.
  const originalFetch = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = (async (url: string) => {
    urls.push(url)
    return new Response(JSON.stringify({ status: "ok" }), { status: 200, headers: { "Content-Type": "application/json" } })
  }) as typeof fetch
  try {
    assert.deepEqual(await aiClient.getWorkforceStatus(), { status: "ok" })
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.deepEqual(urls, ["/api/ai/workforce/status"])
  for (const source of [client, route, dashboard]) {
    assert.doesNotMatch(source, /request<[^>]*>\("\/workforce\/metrics"\)|workforce\\\/metrics|getWorkforceMetrics/)
  }
  assert.match(allowlist, /workforce\\\/status/)
  assert.match(route, /isAllowedAiPath\(path\)/)
})

test("B3 proxy: missing approver token fails closed, never forwards or falls back", async () => {
  const saved = { ...process.env }
  process.env.GRITGRID_AI_API_URL = "http://127.0.0.1:9"
  process.env.GRITGRID_AI_API_TOKEN = "general-dummy"
  delete process.env.GRITGRID_AI_APPROVER_TOKEN
  let fetchCalls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => { fetchCalls += 1; return new Response("{}") }) as typeof fetch
  try {
    await assert.rejects(
      proxyAiRequest("/approvals/1/approve", { method: "POST" }, "approver"),
      (error: unknown) => error instanceof BackendConfigError
        && !String((error as Error).message).includes("general-dummy"),
    )
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

test("B3 proxy: approver token only on decision kind, general token otherwise, no leakage", async () => {
  const saved = { ...process.env }
  process.env.GRITGRID_AI_API_URL = "http://127.0.0.1:9"
  process.env.GRITGRID_AI_API_TOKEN = "general-dummy"
  process.env.GRITGRID_AI_APPROVER_TOKEN = "approver-dummy"
  const seen: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("Authorization") ?? "")
    return new Response("{}", { status: 200 })
  }) as typeof fetch
  try {
    await proxyAiRequest("/approvals/1/approve", { method: "POST" }, selectBackendTokenKind("POST", "approvals/1/approve"))
    await proxyAiRequest("/tasks", { method: "POST" }, selectBackendTokenKind("POST", "tasks"))
    await proxyAiRequest("/approvals", {}, selectBackendTokenKind("GET", "approvals"))
    assert.deepEqual(seen, ["Bearer approver-dummy", "Bearer general-dummy", "Bearer general-dummy"])
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

test("browser code never reads backend tokens", () => {
  const client = readFileSync(new URL("../lib/ai/client.ts", import.meta.url), "utf8")
  const browserSection = client.slice(0, client.indexOf("export async function proxyAiRequest"))
  assert.doesNotMatch(browserSection, /GRITGRID_AI_(API|APPROVER)_TOKEN/)
  assert.doesNotMatch(client, /NEXT_PUBLIC_.*TOKEN/)
})

test("B3 proxy route: OWNER-only decision guard runs before upstream, query rejected", () => {
  const route = readFileSync(new URL("../app/api/ai/[...path]/route.ts", import.meta.url), "utf8")
  assert.match(route, /proxyAuthRoles\(request\.method, path\)/)
  assert.match(route, /await requireRole\(authRoles\)/)
  // Method+path allowlist rejects non-contract verbs before auth/upstream.
  assert.match(route, /isAllowedAiMethodPath\(request\.method, path\)/)
  // Call sites, not imports (Astra 8278117487 P2-3): a bare name
  // indexOf matches the import block and proves no ordering.
  const allowAt = route.indexOf("isAllowedAiMethodPath(request.method, path)")
  const roleAt = route.indexOf("await requireRole(authRoles)")
  const proxyAt = route.indexOf("await proxyAiRequest(")
  assert.ok(allowAt > -1 && roleAt > -1 && proxyAt > -1)
  assert.ok(allowAt < roleAt && roleAt < proxyAt)
  assert.match(route, /decision && request\.nextUrl\.search/)
  assert.match(route, /selectBackendTokenKind\(request\.method, path\)/)
})

test("P1: protected GETs require a session; only health is public", () => {
  assert.equal(proxyAuthRoles("GET", "health"), null)
  for (const path of ["agents", "agents/ceo", "tasks", "tasks/1", "approvals", "artifacts", "artifacts/abc", "events", "runs", "memory", "memory/1", "providers", "workforce/status"]) {
    assert.deepEqual(proxyAuthRoles("GET", path), ["OWNER", "MANAGER", "EMPLOYEE"], path)
  }
  // Near-miss health variants are not public.
  for (const path of ["health/extra", "Health", "health "]) {
    assert.notEqual(proxyAuthRoles("GET", path), null, path)
  }
  // Mutations and decisions keep their stricter policies, health included.
  assert.deepEqual(proxyAuthRoles("POST", "health"), ["OWNER", "MANAGER"])
  assert.deepEqual(proxyAuthRoles("POST", "tasks"), ["OWNER", "MANAGER"])
  assert.deepEqual(proxyAuthRoles("DELETE", "tasks/1"), ["OWNER", "MANAGER"])
  assert.deepEqual(proxyAuthRoles("POST", "approvals/1/approve"), ["OWNER"])
  assert.deepEqual(proxyAuthRoles("get", "tasks"), ["OWNER", "MANAGER", "EMPLOYEE"])
})

test("P1: auth guard runs before upstream proxying in route source", () => {
  const route = readFileSync(new URL("../app/api/ai/[...path]/route.ts", import.meta.url), "utf8")
  const rolesAt = route.indexOf("proxyAuthRoles(request.method, path)")
  const roleAt = route.indexOf("await requireRole(authRoles)")
  const proxyAt = route.indexOf("await proxyAiRequest(")
  assert.ok(rolesAt > -1 && roleAt > -1 && proxyAt > -1)
  assert.ok(rolesAt < proxyAt && roleAt < proxyAt)
})

test("health honesty: positive healthy shape only, incl. database", () => {
  assert.equal(backendHealthIsOk({ api: "healthy", status: "healthy", database: "healthy" }), true)
  assert.equal(backendHealthIsOk({ status: "healthy", database: "healthy" }), true)
  assert.equal(backendHealthIsOk({ status: "ok", database: "configured" }), false)
  assert.equal(backendHealthIsOk({ status: "healthy" }), false)
  assert.equal(backendHealthIsOk({ database: "healthy" }), false)
  assert.equal(backendHealthIsOk({ api: "degraded", status: "healthy", database: "healthy" }), false)
  assert.equal(backendHealthIsOk({ status: "degraded", database: "healthy" }), false)
  assert.equal(backendHealthIsOk({ status: "healthy", database: "not_configured" }), false)
  assert.equal(backendHealthIsOk(null), false)
  assert.equal(backendHealthIsOk(undefined), false)
  const dashboard = readFileSync(
    new URL("../components/workbench/workforce-dashboard.tsx", import.meta.url),
    "utf8",
  )
  assert.match(dashboard, /backendHealthIsOk\(healthResult\.value\)/)
  assert.doesNotMatch(dashboard, /setHealthOk\(healthResult\.status === "fulfilled"\)/)
})

test("proxy: missing general token fails closed in production, before forwarding", async () => {
  const saved = { ...process.env }
  process.env.GRITGRID_AI_API_URL = "http://127.0.0.1:9"
  delete process.env.GRITGRID_AI_API_TOKEN
  Object.assign(process.env, { NODE_ENV: "production" })
  let fetchCalls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => { fetchCalls += 1; return new Response("{}") }) as typeof fetch
  try {
    await assert.rejects(
      proxyAiRequest("/tasks", {}, "general"),
      (error: unknown) => error instanceof BackendConfigError
        && /GRITGRID_AI_API_TOKEN/.test(String((error as Error).message)),
    )
    assert.equal(fetchCalls, 0)
    // Whitespace-only is also missing.
    process.env.GRITGRID_AI_API_TOKEN = "   "
    await assert.rejects(proxyAiRequest("/tasks", {}, "general"), BackendConfigError)
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

test("proxy: tokenless local dev and public health (none) still forward, no credential attached", async () => {
  const saved = { ...process.env }
  process.env.GRITGRID_AI_API_URL = "http://127.0.0.1:9"
  delete process.env.GRITGRID_AI_API_TOKEN
  const seen: Array<string | null> = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("Authorization"))
    return new Response("{}", { status: 200 })
  }) as typeof fetch
  try {
    Object.assign(process.env, { NODE_ENV: "development" })
    await proxyAiRequest("/tasks", {}, "general")
    // Health is exempt even in production, and never carries a token
    // even when one is configured.
    Object.assign(process.env, { NODE_ENV: "production" })
    process.env.GRITGRID_AI_API_TOKEN = "general-dummy"
    process.env.GRITGRID_AI_API_URL = "https://backend.example.com"
    await proxyAiRequest("/health", {}, selectBackendTokenKind("GET", "health"))
    assert.deepEqual(seen, [null, null])
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

import { isAllowedAiMethodPath } from "../lib/ceo-centre.ts"
import {
  backendBaseUrlAllowedForEnv,
  isSafeProxySegment,
  mutationContentTypeAllowed,
  mutationOriginAllowed,
  proxyUpstreamTimeoutMs,
} from "../lib/workbench-helpers.ts"

test("G-W3 method+path allowlist: known path never authorises every verb", () => {
  const allowed: Array<[string, string]> = [
    ["GET", "health"], ["GET", "agents"], ["GET", "agents/ceo"],
    ["POST", "agents/ceo/tasks"], ["GET", "workforce/status"],
    ["GET", "tasks"], ["POST", "tasks"], ["GET", "tasks/1"],
    ["POST", "tasks/1/execute"], ["POST", "tasks/1/cancel"],
    ["POST", "orchestrator/run"], ["GET", "artifacts"], ["GET", "providers"],
    ["GET", "memory"], ["POST", "memory"], ["PUT", "memory/1"],
    ["DELETE", "memory/1"], ["GET", "approvals"],
    ["POST", "approvals/1/approve"], ["GET", "events"], ["GET", "runs"],
  ]
  for (const [m, path] of allowed) assert.equal(isAllowedAiMethodPath(m, path), true, `${m} ${path}`)
  const denied: Array<[string, string]> = [
    ["POST", "health"], ["DELETE", "health"], ["POST", "approvals"],
    ["PUT", "tasks/1"], ["DELETE", "tasks/1"], ["GET", "tasks/1/execute"],
    ["GET", "orchestrator/run"], ["PUT", "memory"], ["POST", "memory/1"],
    ["GET", "approvals/1/approve"], ["POST", "providers"], ["POST", "events"],
    ["DELETE", "agents/ceo"], ["PUT", "workforce/status"],
  ]
  for (const [m, path] of denied) assert.equal(isAllowedAiMethodPath(m, path), false, `${m} ${path}`)
})

test("G-W3 segment safety, CSRF origin/content-type, timeout classes", () => {
  for (const ok of ["tasks", "GG-123", "a.b", "ceo"]) assert.equal(isSafeProxySegment(ok), true, ok)
  for (const bad of ["", ".", "..", "ceo/tasks", "a\\b", "a\nb"]) {
    assert.equal(isSafeProxySegment(bad), false, JSON.stringify(bad))
  }
  assert.equal(mutationOriginAllowed("https://workbench.example", "https://workbench.example", "same-origin"), true)
  assert.equal(mutationOriginAllowed("https://workbench.example", "https://evil.example", "cross-site"), false)
  assert.equal(mutationOriginAllowed("https://workbench.example", null, "same-site"), false)
  assert.equal(mutationOriginAllowed("https://workbench.example", null, null), true)
  assert.equal(mutationContentTypeAllowed("application/json; charset=utf-8"), true)
  assert.equal(mutationContentTypeAllowed("application/x-www-form-urlencoded"), false)
  assert.equal(mutationContentTypeAllowed(null), true)
  assert.equal(proxyUpstreamTimeoutMs("GET", "tasks"), 25_000)
  assert.equal(proxyUpstreamTimeoutMs("POST", "tasks/1/execute"), 60_000)
  assert.equal(proxyUpstreamTimeoutMs("POST", "approvals/1/approve"), 60_000)
})

test("G-W3 production backend URL must be https public; local dev unaffected", () => {
  assert.equal(backendBaseUrlAllowedForEnv("https://gritgrid-ai.onrender.com", "production"), true)
  assert.equal(backendBaseUrlAllowedForEnv("http://127.0.0.1:8000", "production"), false)
  assert.equal(backendBaseUrlAllowedForEnv("https://localhost", "production"), false)
  assert.equal(backendBaseUrlAllowedForEnv("https://192.168.1.5", "production"), false)
  assert.equal(backendBaseUrlAllowedForEnv("http://127.0.0.1:8000", "development"), true)
})

test("panel gating: Techie/LiveMap panels not mounted against absent routes", () => {
  const dashboard = readFileSync(
    new URL("../components/workbench/workforce-dashboard.tsx", import.meta.url),
    "utf8",
  )
  assert.doesNotMatch(dashboard, /<TechieSubmitPanel/)
  assert.doesNotMatch(dashboard, /<LiveWorkforceMap/)
  assert.match(dashboard, /Not available on the deployed backend yet/)
  assert.match(dashboard, /does not submit to or poll endpoints/)
})

test("outcome-unknown classification is never generic timeout/unreachable", () => {
  const detail = "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly"
  for (const status of [504, 502, 0]) {
    const failure = classifyBackendFailure(status, detail)
    assert.equal(failure.kind, "outcome-unknown", String(status))
    assert.match(failure.message, /do not resubmit/)
  }
  assert.equal(classifyBackendFailure(504).kind, "timeout")
})

test("workforce status positive shape validation", () => {
  const good = {
    status: "online", total_agents: 12, active_agents: 3, pending_tasks: 1,
    running_tasks: 2, completed_tasks: 4, failed_tasks: 0,
    pending_approvals: 1, artifact_count: 5,
  }
  assert.equal(workforceStatusIsValid(good), true)
  for (const bad of [null, [], {}, { ...good, status: "" }, { ...good, running_tasks: "2" },
    { ...good, artifact_count: -1 }, { ...good, total_agents: Number.NaN }]) {
    assert.equal(workforceStatusIsValid(bad), false, JSON.stringify(bad))
  }
  const dashboard = readFileSync(
    new URL("../components/workbench/workforce-dashboard.tsx", import.meta.url), "utf8")
  assert.match(dashboard, /workforceStatusIsValid\(statusResult\.value\)/)
  assert.match(dashboard, /getApprovals\("approved"\)/)
  assert.match(dashboard, /getApprovals\("rejected"\)/)
})

test("production URL guard: trailing-dot/mapped/private/internal/non-root rejected", () => {
  for (const bad of [
    "https://localhost.", "https://foo.localhost.", "https://svc.internal",
    "https://db.lan", "https://host.home.arpa", "https://[::ffff:127.0.0.1]",
    "https://[::ffff:7f00:1]", "https://[fd00::1]", "https://[fe80::1]",
    "https://[ff02::1]", "https://100.64.1.1", "https://198.18.0.1",
    "https://224.0.0.1", "https://backend.example.com/base",
    "https://backend.example.com/api/v1",
  ]) assert.equal(backendBaseUrlAllowedForEnv(bad, "production"), false, bad)
  assert.equal(backendBaseUrlAllowedForEnv("https://gritgrid-ai.onrender.com", "production"), true)
  assert.equal(backendBaseUrlAllowedForEnv("https://[2606:4700::1]", "production"), true)
})

test("proxy: equal general/approver tokens fail closed before forwarding", async () => {
  const saved = { ...process.env }
  process.env.GRITGRID_AI_API_URL = "https://backend.example.com"
  process.env.GRITGRID_AI_API_TOKEN = "same-dummy"
  process.env.GRITGRID_AI_APPROVER_TOKEN = "same-dummy"
  let fetchCalls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => { fetchCalls += 1; return new Response("{}") }) as typeof fetch
  try {
    await assert.rejects(proxyAiRequest("/tasks", {}, "general"), BackendConfigError)
    await assert.rejects(
      proxyAiRequest("/approvals/1/approve", { method: "POST" }, "approver"),
      BackendConfigError,
    )
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

test("proxy: bounded upstream body inside deadline; oversize/slow-drip classified", async () => {
  const saved = { ...process.env }
  process.env.GRITGRID_AI_API_URL = "https://backend.example.com"
  process.env.GRITGRID_AI_API_TOKEN = "general-dummy"
  delete process.env.GRITGRID_AI_APPROVER_TOKEN
  const originalFetch = globalThis.fetch
  const { BackendOutcomeUnknownError } = await import("../lib/ai/client.ts")
  try {
    // Oversized mutation response (declared): status preserved with
    // discarded body (GPT P2 on #46); the route's malformed-2xx
    // rule maps it to outcome-unknown, never a typed success.
    globalThis.fetch = (async () => new Response("{}", {
      headers: { "Content-Type": "application/json", "Content-Length": String(2 * 1024 * 1024) },
    })) as typeof fetch
    const oversizeMutation = await proxyAiRequest("/tasks", { method: "POST" }, "general")
    assert.equal(oversizeMutation.status, 200)
    assert.equal(await oversizeMutation.text(), "")
    // Oversized read body streamed: likewise preserved empty, route
    // maps malformed 2xx read to unavailable — not success.
    globalThis.fetch = (async () => new Response(
      new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new Uint8Array(3 * 1024 * 1024)); c.close() },
      }),
      { headers: { "Content-Type": "application/json" } },
    )) as typeof fetch
    const oversizeRead = await proxyAiRequest("/tasks", {}, "general")
    assert.equal(oversizeRead.status, 200)
    assert.equal(await oversizeRead.text(), "")
    // Slow drip after headers: deadline covers body read; mutation
    // timeout is outcome-unknown (persisted-then-response-lost shape).
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("{\"persisted\":true"))
          init?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")))
        },
      }),
      { headers: { "Content-Type": "application/json" } },
    )) as typeof fetch
    await assert.rejects(
      proxyAiRequest("/tasks/1/execute", { method: "POST" }, "general", 30),
      BackendOutcomeUnknownError,
    )
    // Redirects are refused, credentials never replayed.
    let seenRedirect: unknown
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seenRedirect = init?.redirect
      throw new TypeError("redirect")
    }) as typeof fetch
    await assert.rejects(
      proxyAiRequest("/tasks", { method: "POST" }, "general"),
      BackendOutcomeUnknownError,
    )
    assert.equal(seenRedirect, "error")
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

test("browser client: memory mutations use long timeout, redirect error", async () => {
  // Behaviour: each memory mutation dispatches once with
  // redirect:"error" and an abort signal (the long mutation
  // deadline), and only an identifying-field record is success.
  const originalFetch = globalThis.fetch
  const seen: Array<{ url: string; init: RequestInit }> = []
  const replies: Record<string, unknown> = {
    "POST /api/ai/memory": { id: 1, memory_key: "k" },
    "PUT /api/ai/memory/1": { id: 1, memory_key: "k" },
    "DELETE /api/ai/memory/1": { deleted: true, id: 1 },
  }
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, init })
    return new Response(JSON.stringify(replies[`${init.method} ${url}`]), {
      status: 200, headers: { "Content-Type": "application/json" },
    })
  }) as typeof fetch
  try {
    assert.equal(MUTATION_REQUEST_TIMEOUT_MS > REQUEST_TIMEOUT_MS, true)
    await aiClient.createMemory({ memory_key: "k", content: "c", memory_type: "company" })
    await aiClient.updateMemory(1, { content: "c2" })
    await aiClient.deleteMemory(1)
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.deepEqual(seen.map(({ url, init }) => `${init.method} ${url}`),
    ["POST /api/ai/memory", "PUT /api/ai/memory/1", "DELETE /api/ai/memory/1"])
  for (const { init } of seen) {
    assert.equal(init.redirect, "error")
    assert.ok(init.signal instanceof AbortSignal)
  }
})

import { readBoundedProxyBody } from "../lib/workbench-helpers.ts"

test("classify: outcome-unknown wins first over session/forbidden/auth/config", () => {
  const detail = "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly"
  for (const status of [401, 403, 500, 502, 503, 504, 0]) {
    assert.equal(classifyBackendFailure(status, detail).kind, "outcome-unknown", String(status))
  }
  // Even when the detail also mentions config/auth names.
  assert.equal(
    classifyBackendFailure(503, `${detail} GRITGRID_AI_API_TOKEN not configured`).kind,
    "outcome-unknown",
  )
})

test("classify: equal-token and HTTPS-origin config 503s classify config, not unreachable", () => {
  const equal = classifyBackendFailure(
    503,
    "GRITGRID_AI_API_TOKEN and GRITGRID_AI_APPROVER_TOKEN must be distinct; protected backend requests are unavailable",
  )
  assert.equal(equal.kind, "config")
  assert.match(equal.message, /must be distinct/)
  const https = classifyBackendFailure(
    503,
    "GRITGRID_AI_API_URL must be an HTTPS public backend origin in production",
  )
  assert.equal(https.kind, "config")
  assert.match(https.message, /GRITGRID_AI_API_URL/)
  assert.match(https.message, /HTTPS public/)
  // Generic unavailable 503 remains unreachable.
  assert.equal(classifyBackendFailure(503, "AI Workforce backend is unavailable").kind, "unreachable")
})

test("workforce: positive status allowlist and integer counts only", () => {
  const good = {
    status: "online", total_agents: 12, active_agents: 3, pending_tasks: 1,
    running_tasks: 2, completed_tasks: 4, failed_tasks: 0,
    pending_approvals: 1, artifact_count: 5,
  }
  for (const status of ["online", "healthy", "available", "ready", " Online "]) {
    assert.equal(workforceStatusIsValid({ ...good, status }), true, status)
  }
  for (const status of ["degraded", "offline", "banana", "unknown", "unavailable", ""]) {
    assert.equal(workforceStatusIsValid({ ...good, status }), false, status)
  }
  for (const bad of [
    { ...good, running_tasks: 1.5 },
    { ...good, artifact_count: 2 ** 60 },
    { ...good, total_agents: Number.POSITIVE_INFINITY },
    { ...good, pending_tasks: -0.5 },
    { ...good, active_agents: 13 },
  ]) assert.equal(workforceStatusIsValid(bad), false, JSON.stringify(bad))
})

test("production URL guard: single-label/reserved suffix/IPv6 embedding rejected", () => {
  for (const bad of [
    "https://backend", "https://metadata", "https://intranet", "https://backend.",
    "https://svc.localdomain", "https://svc.private", "https://svc.arpa",
    "https://svc.onion", "https://svc.test", "https://svc.example", "https://svc.invalid",
    "https://[64:ff9b::a9fe:a9fe]", "https://[64:ff9b:1::a9fe:a9fe]",
    "https://[2002:7f00:1::]", "https://[2002:0808:0808::]",
    "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]",
    "https://[fec0::1]", "https://[feff::1]", "https://[100::1]",
    "https://[2001:2::1]", "https://[3fff::1]", "https://[2001:db8::1]",
    "https://[::ffff:8.8.8.8]", "https://[::8.8.8.8]", "https://[5f00::1]",
  ]) assert.equal(backendBaseUrlAllowedForEnv(bad, "production"), false, bad)
  for (const ok of [
    "https://gritgrid-ai.onrender.com", "https://backend.example.com",
    "https://[2606:4700::1]", "https://[2001:4860:4860::8888]",
  ]) assert.equal(backendBaseUrlAllowedForEnv(ok, "production"), true, ok)
  // Local development single-label/http remains allowed.
  assert.equal(backendBaseUrlAllowedForEnv("http://backend:8000", "development"), true)
})

test("request body: slow-drip deadline, bounded cancel, null body empty", async () => {
  assert.deepEqual(await readBoundedProxyBody(null), { ok: true, body: "" })
  assert.deepEqual(await readBoundedProxyBody(undefined), { ok: true, body: "" })
  // Slow drip under the cap: partial chunk then silence -> timeout,
  // and a cancel that never settles is abandoned within its bound.
  let cancelCalls = 0
  const drip = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode('{"title":"x"')) },
    cancel() { cancelCalls += 1; return new Promise<void>(() => undefined) },
  })
  const started = Date.now()
  const timedOut = await readBoundedProxyBody(drip, 256 * 1024, 40, 30)
  assert.deepEqual(timedOut, { ok: false, reason: "timeout" })
  assert.equal(cancelCalls, 1)
  assert.ok(Date.now() - started < 2_000, "deadline + bounded cancel must not hang")
  // Oversize with a hung cancel is likewise bounded.
  const big = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new Uint8Array(300_000)) },
    cancel() { return new Promise<void>(() => undefined) },
  })
  assert.deepEqual(await readBoundedProxyBody(big, 256 * 1024, 5_000, 30), { ok: false, reason: "too-large" })
  // Normal body within deadline reads exactly.
  const okStream = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode('{"a":')); c.enqueue(new TextEncoder().encode("1}")); c.close() },
  })
  assert.deepEqual(await readBoundedProxyBody(okStream), { ok: true, body: '{"a":1}' })
  // Route wiring: deadline reader used, no text() fallback.
  const route = readFileSync(new URL("../app/api/ai/[...path]/route.ts", import.meta.url), "utf8")
  assert.match(route, /readBoundedProxyBody\(request\.body\)/)
  assert.doesNotMatch(route, /request\.text\(\)/)
})

test("browser client: mutation 5xx detail cannot bypass outcome-unknown; pre-forward config preserved", async () => {
  const originalFetch = globalThis.fetch
  try {
    for (const [status, detail] of [[500, "persisted then exploded"], [502, ""], [503, "safe to retry"]] as const) {
      globalThis.fetch = (async () => new Response(
        JSON.stringify({ detail }), { status, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch
      await assert.rejects(
        aiClient.createTask({ title: "x" } as never),
        (error: unknown) => error instanceof AiApiError && error.status === 504
          && /outcome is unknown/.test(error.message) && /do not resubmit/.test(error.message)
          && !/safe to retry|persisted then/.test(error.message),
        String(status),
      )
    }
    // Explicitly pre-forward config 503 keeps its diagnostic.
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ detail: "GRITGRID_AI_API_TOKEN is not configured; protected backend requests are unavailable" }),
      { status: 503, headers: { "Content-Type": "application/json", "X-Workbench-Pre-Forward": "backend-config" } },
    )) as typeof fetch
    await assert.rejects(
      aiClient.createTask({ title: "x" } as never),
      (error: unknown) => error instanceof AiApiError && /GRITGRID_AI_API_TOKEN/.test(error.message),
    )
    // Definitive mutation 4xx detail still passes through.
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ detail: "title is required" }),
      { status: 422, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch
    await assert.rejects(
      aiClient.createTask({ title: "x" } as never),
      (error: unknown) => error instanceof AiApiError && error.status === 422 && /title is required/.test(error.message),
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("browser client: 204/205 record mutation outcome-unknown; invalid/empty/null 2xx likewise", async () => {
  const originalFetch = globalThis.fetch
  try {
    for (const status of [204, 205]) {
      // No identifying fields: never a synthesised {} success
      // (Astra #54 P2); operator reconciles persisted state.
      globalThis.fetch = (async () => new Response(null, { status })) as typeof fetch
      await assert.rejects(
        aiClient.deleteMemory(1),
        (error: unknown) => error instanceof AiApiError && error.status === 504 && error.outcomeUnknown,
        String(status),
      )
    }
    for (const body of ["", "not json{", "null"]) {
      globalThis.fetch = (async () => new Response(body, {
        status: 201, headers: { "Content-Type": "application/json" },
      })) as typeof fetch
      await assert.rejects(
        aiClient.createTask({ title: "x" } as never),
        (error: unknown) => error instanceof AiApiError && error.status === 504
          && /outcome is unknown/.test(error.message),
        JSON.stringify(body),
      )
      globalThis.fetch = (async () => new Response(body, {
        status: 200, headers: { "Content-Type": "application/json" },
      })) as typeof fetch
      await assert.rejects(
        aiClient.getTasks(),
        (error: unknown) => error instanceof AiApiError && error.status === 502,
        JSON.stringify(body),
      )
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("proxy: upstream 204/205 preserved without throw", async () => {
  const saved = { ...process.env }
  process.env.GRITGRID_AI_API_URL = "https://backend.example.com"
  process.env.GRITGRID_AI_API_TOKEN = "general-dummy"
  delete process.env.GRITGRID_AI_APPROVER_TOKEN
  const originalFetch = globalThis.fetch
  try {
    for (const status of [204, 205]) {
      globalThis.fetch = (async () => new Response(null, { status })) as typeof fetch
      const response = await proxyAiRequest("/memory/1", { method: "DELETE" }, "general")
      assert.equal(response.status, status)
      assert.equal(await response.text(), "")
    }
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

test("browser client: mutation upstream 408 outcome-unknown; pre-forward 408 and read 408 preserved", async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ detail: "timed out after commit, safe to retry" }),
      { status: 408, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch
    await assert.rejects(
      aiClient.createTask({ title: "x" } as never),
      (error: unknown) => error instanceof AiApiError && error.status === 504
        && /outcome is unknown/.test(error.message) && /do not resubmit/.test(error.message)
        && !/safe to retry/.test(error.message),
    )
    // Route's own pre-forward body-timeout 408 keeps its diagnostic.
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ detail: "Request body timed out before forwarding" }),
      { status: 408, headers: { "Content-Type": "application/json", "X-Workbench-Pre-Forward": "body-timeout" } },
    )) as typeof fetch
    await assert.rejects(
      aiClient.createTask({ title: "x" } as never),
      (error: unknown) => error instanceof AiApiError && error.status === 408
        && /before forwarding/.test(error.message),
    )
    // Read 408 detail passes through.
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ detail: "read timed out" }),
      { status: 408, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch
    await assert.rejects(
      aiClient.getTasks(),
      (error: unknown) => error instanceof AiApiError && error.status === 408
        && /read timed out/.test(error.message),
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("classify: substring spoofing does not mask status classification", () => {
  // Phrase merely contained in an upstream/user detail: no spoof.
  assert.equal(classifyBackendFailure(401, "note: outcome unknown, retry").kind, "session")
  assert.equal(classifyBackendFailure(403, "outcome is unknown").kind, "forbidden")
  assert.equal(
    classifyBackendFailure(503, "user mentioned GRITGRID_AI_API_TOKEN not configured").kind,
    "unreachable",
  )
  assert.equal(classifyBackendFailure(502, "authentication failed").kind, "unreachable")
  assert.equal(classifyBackendFailure(500, "request timed out").kind, "server")
  // Canonical prefixes still classify as before.
  assert.equal(
    classifyBackendFailure(504, "AI Workforce backend timed out; the outcome is unknown — check").kind,
    "outcome-unknown",
  )
})

test("production URL guard: arbitrary port rejected, default port only", () => {
  for (const bad of [
    "https://gritgrid-ai.onrender.com:8443",
    "https://gritgrid-ai.onrender.com:22",
    "https://backend.example.com:8080",
    "https://[2606:4700::1]:8443",
  ]) assert.equal(backendBaseUrlAllowedForEnv(bad, "production"), false, bad)
  assert.equal(backendBaseUrlAllowedForEnv("https://gritgrid-ai.onrender.com", "production"), true)
  assert.equal(backendBaseUrlAllowedForEnv("https://gritgrid-ai.onrender.com:443", "production"), true)
  // Local development explicit ports remain allowed.
  assert.equal(backendBaseUrlAllowedForEnv("http://127.0.0.1:8000", "development"), true)
})

test("browser client: scalar JSON 2xx and 304 are never typed success", async () => {
  // Behaviour table over the expected-shape seam: scalar/null/array
  // where a record is expected, object where a list is expected,
  // and 304 on both — mutation 504 outcome-unknown, read 502.
  const originalFetch = globalThis.fetch
  const stub = (status: number, body: string | null) => {
    globalThis.fetch = (async () => new Response(body, {
      status, headers: { "Content-Type": "application/json" },
    })) as typeof fetch
  }
  const capture = async (run: () => Promise<unknown>) => {
    try { await run() } catch (error) {
      assert.ok(error instanceof AiApiError, String(error))
      return error as AiApiError
    }
    throw new Error("expected AiApiError")
  }
  try {
    for (const body of ["null", "\"ok\"", "42", "true", "[]", "{}"]) {
      stub(201, body)
      const mutation = await capture(() => aiClient.createTask({ title: "t" } as never))
      assert.equal(mutation.status, 504, body)
      assert.equal(mutation.outcomeUnknown, true, body)
    }
    for (const body of ["null", "\"ok\"", "42", "{}", "[null]", "[42]"]) {
      stub(200, body)
      const read = await capture(() => aiClient.getTasks())
      assert.equal(read.status, 502, body)
      assert.equal(read.outcomeUnknown, false, body)
    }
    stub(304, null)
    const mutation304 = await capture(() => aiClient.createTask({ title: "t" } as never))
    assert.equal(mutation304.status, 504); assert.equal(mutation304.outcomeUnknown, true)
    stub(304, null)
    const read304 = await capture(() => aiClient.getTasks())
    assert.equal(read304.status, 502); assert.equal(read304.outcomeUnknown, false)
    // Positive controls still succeed.
    stub(201, JSON.stringify({ id: 1, task_id: "t1", status: "pending" }))
    assert.equal((await aiClient.createTask({ title: "t" } as never)).task_id, "t1")
    stub(200, JSON.stringify([{ id: 1, task_id: "t1", status: "pending" }]))
    assert.equal((await aiClient.getTasks()).length, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("classify: exact canonical diagnostics only, gritgrid_ai_ prefix spoof rejected", () => {
  // GPT 8277023149: arbitrary gritgrid_ai_ detail embedding a known
  // env name must not enter config classification.
  for (const spoof of [
    "gritgrid_ai_evil GRITGRID_AI_API_TOKEN",
    "gritgrid_ai_api_token is not configured",
    "gritgrid_ai_api_url is not configured; also GRITGRID_AI_APPROVER_TOKEN",
    "api principal token configuration is invalid GRITGRID_AI_API_TOKEN",
  ]) assert.equal(classifyBackendFailure(503, spoof).kind, "unreachable", spoof)
  assert.equal(
    classifyBackendFailure(502, "AI backend authentication failed; check GRITGRID_AI_APPROVER_TOKEN extra").kind,
    "unreachable",
  )
  // Exact canonical diagnostics still classify.
  assert.equal(classifyBackendFailure(503, "GRITGRID_AI_API_URL is not configured").kind, "config")
  assert.equal(
    classifyBackendFailure(502, "AI backend authentication failed; check GRITGRID_AI_APPROVER_TOKEN").kind,
    "backend-auth",
  )
})

test("classify: prototype keys are unreachable, never inherited-object kinds", () => {
  // Buchiki 8277160346: a plain-object exact-match table resolved
  // "constructor"/"__proto__" to inherited Object.prototype values,
  // yielding { kind: undefined } at 503 instead of "unreachable".
  for (const key of ["constructor", "__proto__", "hasOwnProperty", "toString"]) {
    for (const status of [503, 502]) {
      const failure = classifyBackendFailure(status, key)
      assert.equal(failure.kind, "unreachable", `${status} ${key}`)
      assert.equal(typeof failure.message, "string", `${status} ${key}`)
      assert.notEqual(failure.message, "", `${status} ${key}`)
    }
  }
  // Canonical exact matches and spoof rejection are preserved.
  assert.equal(classifyBackendFailure(503, "GRITGRID_AI_API_URL is not configured").kind, "config")
  assert.equal(classifyBackendFailure(503, "API authentication is not configured").kind, "backend-config")
  assert.equal(
    classifyBackendFailure(502, "AI backend authentication failed; check GRITGRID_AI_API_TOKEN").kind,
    "backend-auth",
  )
  assert.equal(
    classifyBackendFailure(503, "gritgrid_ai_evil GRITGRID_AI_API_TOKEN").kind,
    "unreachable",
  )
})

test("browser client: mutation upstream 429 outcome-unknown; pre-forward 429 and read 429 preserved", async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ detail: "rate limited, safe to retry" }),
      { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "30" } },
    )) as typeof fetch
    await assert.rejects(
      aiClient.createTask({ title: "x" } as never),
      (error: unknown) => error instanceof AiApiError && error.status === 504
        && /outcome is unknown/.test(error.message) && /do not resubmit/.test(error.message)
        && !/safe to retry/.test(error.message) && !/retry after/i.test(error.message),
    )
    // An explicitly pre-forward 429 (never forwarded) keeps its diagnostic.
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ detail: "Rate limited before forwarding" }),
      { status: 429, headers: { "Content-Type": "application/json", "X-Workbench-Pre-Forward": "rate-limited" } },
    )) as typeof fetch
    await assert.rejects(
      aiClient.createTask({ title: "x" } as never),
      (error: unknown) => error instanceof AiApiError && error.status === 429
        && /before forwarding/.test(error.message),
    )
    // Read 429 detail passes through for wait messaging.
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ detail: "slow down" }),
      { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "30" } },
    )) as typeof fetch
    await assert.rejects(
      aiClient.getTasks(),
      (error: unknown) => error instanceof AiApiError && error.status === 429
        && /slow down/.test(error.message) && /retry after 30s/.test(error.message),
    )
    // 425 Too Early = not processed: definitive, detail preserved.
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ detail: "too early" }),
      { status: 425, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch
    await assert.rejects(
      aiClient.createTask({ title: "x" } as never),
      (error: unknown) => error instanceof AiApiError && error.status === 425
        && /too early/.test(error.message),
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("browser client: pre-forward empty-detail 429/408/5xx keeps status, never outcome-unknown message", async () => {
  // Astra 8278117487 P2-1: pre-forward = never forwarded, so message
  // and status must agree — no canonical outcome-unknown text riding
  // a retryable status, and classification must not say outcome-unknown.
  const originalFetch = globalThis.fetch
  try {
    for (const status of [429, 408, 500, 502, 503]) {
      for (const body of [JSON.stringify({ detail: "" }), JSON.stringify({ detail: "  " }), "{}"]) {
        globalThis.fetch = (async () => new Response(body, {
          status,
          headers: { "Content-Type": "application/json", "X-Workbench-Pre-Forward": "test-marker", "Retry-After": "30" },
        })) as typeof fetch
        await assert.rejects(
          aiClient.createTask({ title: "x" } as never),
          (error: unknown) => error instanceof AiApiError && error.status === status
            && error.message === `AI backend returned ${status}`
            && !/outcome is unknown|do not resubmit|retry after/i.test(error.message)
            && classifyBackendFailure(error.status, error.message).kind !== "outcome-unknown",
          `${status} ${body}`,
        )
      }
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("classify: read 429 is rate-limited wait; outcome-unknown detail still wins", () => {
  const limited = classifyBackendFailure(429, "slow down")
  assert.equal(limited.kind, "rate-limited")
  assert.match(limited.message, /[Ww]ait/)
  assert.equal(classifyBackendFailure(429).kind, "rate-limited")
  // Converted mutation 429 carries the canonical outcome-unknown detail:
  // it must never be reclassified as a safe wait-and-retry.
  assert.equal(
    classifyBackendFailure(
      429,
      "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly",
    ).kind,
    "outcome-unknown",
  )
  // 425 is not rate-limited and not outcome-unknown.
  assert.notEqual(classifyBackendFailure(425, "too early").kind, "rate-limited")
  assert.notEqual(classifyBackendFailure(425, "too early").kind, "outcome-unknown")
})

test("mergeApprovalLists: dedupe by id, terminal wins over pending copy", () => {
  const pending = [{ id: 1, status: "pending" }, { id: 2, status: "pending" }, { id: 2, status: "pending" }]
  const approved = [{ id: 2, status: "approved" }, { id: 3, status: "approved" }]
  const rejected = [{ id: 3, status: "rejected" }, { id: 4, status: "rejected" }]
  // Concurrent lists: id 2 decided between calls (pending + approved),
  // id 3 contradictory terminal copies (first terminal wins), id 2
  // duplicated inside one list. One record per id, first-appearance order.
  assert.deepEqual(mergeApprovalLists([pending, approved, rejected]), [
    { id: 1, status: "pending" },
    { id: 2, status: "approved" },
    { id: 3, status: "approved" },
    { id: 4, status: "rejected" },
  ])
  assert.deepEqual(mergeApprovalLists([[], [], []]), [])
  // A pending copy never downgrades an already-terminal record.
  assert.deepEqual(
    mergeApprovalLists([[{ id: 5, status: "rejected" }], [{ id: 5, status: "pending" }]]),
    [{ id: 5, status: "rejected" }],
  )
})

test("dashboard: approval lists settle individually, partial failure labelled", () => {
  const dashboard = readFileSync(
    new URL("../components/workbench/workforce-dashboard.tsx", import.meta.url), "utf8")
  // One failed list must not discard the loaded ones (no Promise.all
  // over the three approval lists), partial state reaches the view,
  // and total failure still rejects the approvals resource.
  assert.match(dashboard, /Promise\.allSettled\(\[\s*aiClient\.getApprovals\("pending"\)/)
  assert.doesNotMatch(dashboard, /Promise\.all\(\[\s*aiClient\.getApprovals/)
  assert.match(dashboard, /mergeApprovalLists\(loaded\.map/)
  assert.match(dashboard, /partial=\{approvalsPartial\}/)
  assert.match(dashboard, /Some approval lists could not be loaded/)
})


test("proxy: real proxyAiRequest preserves clamped Retry-After on 429 only", async () => {
  const saved = { ...process.env }
  process.env.GRITGRID_AI_API_URL = "http://127.0.0.1:9"
  delete process.env.GRITGRID_AI_API_TOKEN
  delete process.env.GRITGRID_AI_APPROVER_TOKEN
  Object.assign(process.env, { NODE_ENV: "development" })
  const originalFetch = globalThis.fetch
  try {
    for (const [upstream, expected] of [["30", "30"], ["0", "1"], ["999999", "300"], ["soon", null]] as const) {
      globalThis.fetch = (async () => new Response(
        JSON.stringify({ detail: "slow down" }),
        { status: 429, headers: { "Content-Type": "application/json", "Retry-After": upstream, "Set-Cookie": "x=1" } },
      )) as typeof fetch
      const response = await proxyAiRequest("/tasks", {}, "general")
      assert.equal(response.status, 429)
      assert.equal(response.headers.get("retry-after"), expected, upstream)
      assert.equal(response.headers.get("set-cookie"), null)
    }
    // Non-429 never carries Retry-After through reconstruction.
    globalThis.fetch = (async () => new Response("{}", {
      status: 200, headers: { "Content-Type": "application/json", "Retry-After": "30" },
    })) as typeof fetch
    const ok = await proxyAiRequest("/tasks", {}, "general")
    assert.equal(ok.headers.get("retry-after"), null)
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

// --- Astra R89 successor audit pins (gritgrid-ai Issue #70 8278349311) ---

test("R89 proxy: already-aborted signal never forwards; invalid timeout budget fail-closed", async () => {
  const saved = { ...process.env }
  process.env.GRITGRID_AI_API_URL = "https://backend.example.com"
  process.env.GRITGRID_AI_API_TOKEN = "test-token"
  delete process.env.GRITGRID_AI_APPROVER_TOKEN
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => { calls += 1; return new Response("{}", { headers: { "Content-Type": "application/json" } }) }) as typeof fetch
  try {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      proxyAiRequest("/tasks", { method: "POST", signal: controller.signal }, "general"),
      BackendAbortedBeforeForwardError,
    )
    await assert.rejects(
      proxyAiRequest("/tasks", { signal: controller.signal }, "general"),
      BackendAbortedBeforeForwardError,
    )
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        proxyAiRequest("/tasks", { method: "POST" }, "general", bad),
        BackendAbortedBeforeForwardError,
        String(bad),
      )
    }
    assert.equal(calls, 0, "aborted/expired-before-forward must never reach upstream")
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

test("R89 proxy: stalled response body hits hard deadline, cancel called and bounded", async () => {
  const saved = { ...process.env }
  process.env.GRITGRID_AI_API_URL = "https://backend.example.com"
  process.env.GRITGRID_AI_API_TOKEN = "test-token"
  delete process.env.GRITGRID_AI_APPROVER_TOKEN
  const originalFetch = globalThis.fetch
  const { BackendOutcomeUnknownError } = await import("../lib/ai/client.ts")
  try {
    // Body stalls after a partial chunk and ignores the abort signal;
    // cancel itself never settles. Deadline + bounded cancel must win.
    let cancelCalls = 0
    globalThis.fetch = (async () => new Response(
      new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode('{"persisted":true')) },
        cancel() { cancelCalls += 1; return new Promise<void>(() => undefined) },
      }),
      { headers: { "Content-Type": "application/json" } },
    )) as typeof fetch
    const started = Date.now()
    await assert.rejects(
      proxyAiRequest("/tasks/1/execute", { method: "POST" }, "general", 40),
      BackendOutcomeUnknownError,
    )
    assert.ok(cancelCalls >= 1, "stalled body cancel must actually be called")
    assert.ok(Date.now() - started < 2_000, "hard deadline + bounded cancel must not hang")
    // Caller abort mid-flight with a signal-ignoring fetch is likewise hard.
    globalThis.fetch = (async () => new Promise<Response>(() => undefined)) as typeof fetch
    const controller = new AbortController()
    const pending = proxyAiRequest("/tasks", { method: "POST", signal: controller.signal }, "general", 60_000)
    setTimeout(() => controller.abort(), 10)
    await assert.rejects(pending, BackendOutcomeUnknownError)
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

test("R89 proxy: hung cancel on oversize 5xx body is bounded, status preserved for route outcome-unknown", async () => {
  const saved = { ...process.env }
  process.env.GRITGRID_AI_API_URL = "https://backend.example.com"
  process.env.GRITGRID_AI_API_TOKEN = "test-token"
  delete process.env.GRITGRID_AI_APPROVER_TOKEN
  const originalFetch = globalThis.fetch
  const { BackendOutcomeUnknownError } = await import("../lib/ai/client.ts")
  try {
    let cancelCalls = 0
    globalThis.fetch = (async () => new Response(
      new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode("{}")) },
        cancel() { cancelCalls += 1; return new Promise<void>(() => undefined) },
      }),
      { status: 503, headers: { "Content-Type": "application/json", "Content-Length": String(2 * 1024 * 1024) } },
    )) as typeof fetch
    const started = Date.now()
    const oversize503 = await proxyAiRequest("/tasks", { method: "POST" }, "general")
    assert.equal(oversize503.status, 503)
    assert.equal(await oversize503.text(), "")
    assert.equal(cancelCalls, 1)
    assert.ok(Date.now() - started < 2_000, "awaited cancel must never hang the handler")
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

test("R89 pins: browser 304/scalar/status-0 mutation outcome-unknown; bare classifier unchanged", async () => {
  const originalFetch = globalThis.fetch
  try {
    // 304 behavioural (was source-regex only): mutation 504, read 502.
    globalThis.fetch = (async () => new Response(null, { status: 304 })) as typeof fetch
    await assert.rejects(aiClient.createTask({ title: "x" } as never),
      (e: unknown) => e instanceof AiApiError && e.status === 504 && /outcome is unknown/.test(e.message))
    await assert.rejects(aiClient.getTasks(),
      (e: unknown) => e instanceof AiApiError && e.status === 502 && !/outcome is unknown/.test(e.message))
    // Scalar JSON 2xx behavioural: mutation 504, read 502.
    globalThis.fetch = (async () => new Response('"ok"', { status: 201, headers: { "Content-Type": "application/json" } })) as typeof fetch
    await assert.rejects(aiClient.createTask({ title: "x" } as never),
      (e: unknown) => e instanceof AiApiError && e.status === 504 && /outcome is unknown/.test(e.message))
    globalThis.fetch = (async () => new Response('"ok"', { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch
    await assert.rejects(aiClient.getTasks(),
      (e: unknown) => e instanceof AiApiError && e.status === 502)
    // Status-0 mutation (network failure after send): outcome-unknown
    // message wins classification, never safe-to-retry unreachable.
    globalThis.fetch = (async () => { throw new TypeError("fetch failed") }) as typeof fetch
    await assert.rejects(aiClient.createTask({ title: "x" } as never),
      (e: unknown) => e instanceof AiApiError && e.status === 0
        && classifyBackendFailure(e.status, e.message).kind === "outcome-unknown")
    // Bare classifier (no canonical detail) is read-context only and
    // unchanged: 502/503/0 unreachable, message never says safe to retry.
    for (const status of [502, 503, 0]) {
      const failure = classifyBackendFailure(status)
      assert.equal(failure.kind, "unreachable", String(status))
      assert.doesNotMatch(failure.message, /safe to retry/i)
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("R89 pins: omitted method is fetch-default GET read; timeout slack strictly positive", async () => {
  const saved = { ...process.env }
  process.env.GRITGRID_AI_API_URL = "https://backend.example.com"
  process.env.GRITGRID_AI_API_TOKEN = "test-token"
  delete process.env.GRITGRID_AI_APPROVER_TOKEN
  const originalFetch = globalThis.fetch
  try {
    // Omitted method = GET per fetch contract: an upstream 503 read
    // passes through as 503 (route/client mutations always pass an
    // explicit method, so no mutation can take this path).
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ detail: "AI Workforce backend is unavailable" }),
      { status: 503, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch
    const response = await proxyAiRequest("/tasks", {}, "general")
    assert.equal(response.status, 503)
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
  const { MUTATION_UPSTREAM_TIMEOUT_MS, PROXY_REQUEST_BODY_TIMEOUT_MS, READ_UPSTREAM_TIMEOUT_MS } =
    await import("../lib/workbench-helpers.ts")
  assert.ok(REQUEST_TIMEOUT_MS > READ_UPSTREAM_TIMEOUT_MS, "read slack must be positive")
  assert.ok(
    MUTATION_REQUEST_TIMEOUT_MS > PROXY_REQUEST_BODY_TIMEOUT_MS + MUTATION_UPSTREAM_TIMEOUT_MS,
    "mutation slack over body+upstream must be positive",
  )
  assert.equal(REQUEST_TIMEOUT_MS - READ_UPSTREAM_TIMEOUT_MS, 10_000)
  assert.equal(MUTATION_REQUEST_TIMEOUT_MS - PROXY_REQUEST_BODY_TIMEOUT_MS - MUTATION_UPSTREAM_TIMEOUT_MS, 5_000)
})

// --- Astra formal review 6582645065 P3 successor pins ---
test("P3 proxy: pre-try throws (equal tokens, invalid Headers) unlink caller + clear timer", async () => {
  const saved = { ...process.env }
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => { fetchCalls += 1; return new Response("{}") }) as typeof fetch
  const spySignal = () => {
    const controller = new AbortController()
    let added = 0
    let removed = 0
    const signal = controller.signal
    const add = signal.addEventListener.bind(signal)
    const remove = signal.removeEventListener.bind(signal)
    signal.addEventListener = ((...args: Parameters<typeof signal.addEventListener>) => { added += 1; return add(...args) }) as typeof signal.addEventListener
    signal.removeEventListener = ((...args: Parameters<typeof signal.removeEventListener>) => { removed += 1; return remove(...args) }) as typeof signal.removeEventListener
    return { signal, counts: () => ({ added, removed }) }
  }
  try {
    process.env.GRITGRID_AI_API_URL = "https://backend.example.com"
    // Equal-token branch previously cleared the timer but leaked the
    // caller abort listener.
    process.env.GRITGRID_AI_API_TOKEN = "same-token"
    process.env.GRITGRID_AI_APPROVER_TOKEN = "same-token"
    const equal = spySignal()
    await assert.rejects(
      proxyAiRequest("/tasks", { method: "POST", signal: equal.signal }, "general"),
      BackendConfigError,
    )
    assert.deepEqual(equal.counts(), { added: 1, removed: 1 })
    // Invalid Headers construction previously threw before try/finally,
    // leaking both listener and timer.
    process.env.GRITGRID_AI_APPROVER_TOKEN = "approver-token"
    const badHeaders = spySignal()
    await assert.rejects(
      proxyAiRequest("/tasks", {
        method: "POST",
        signal: badHeaders.signal,
        headers: [["bad header name", "x"]],
      }, "general"),
      TypeError,
    )
    assert.deepEqual(badHeaders.counts(), { added: 1, removed: 1 })
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

test("P3 proxy: timeoutMs above setTimeout overflow fail-closed pre-forward; boundary allowed", async () => {
  const saved = { ...process.env }
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => { fetchCalls += 1; return new Response("{}") }) as typeof fetch
  try {
    process.env.GRITGRID_AI_API_URL = "https://backend.example.com"
    process.env.GRITGRID_AI_API_TOKEN = "general-token"
    delete process.env.GRITGRID_AI_APPROVER_TOKEN
    // 2^31 would overflow setTimeout to a ~1ms abort; it must be
    // rejected pre-forward instead of firing almost immediately.
    for (const absurd of [2 ** 31, Number.MAX_SAFE_INTEGER]) {
      const started = Date.now()
      await assert.rejects(
        proxyAiRequest("/tasks", { method: "POST" }, "general", absurd),
        (e: unknown) => e instanceof BackendAbortedBeforeForwardError
          && /invalid timeout budget/.test(e.message),
      )
      assert.ok(Date.now() - started < 1_000)
    }
    assert.equal(fetchCalls, 0)
    // Exactly 2^31 - 1 is accepted (and its timer cleared on success,
    // so this test does not wait ~24 days).
    const { MAX_TIMEOUT_MS } = await import("../lib/ai/client.ts")
    assert.equal(MAX_TIMEOUT_MS, 2_147_483_647)
    const response = await proxyAiRequest("/tasks", {}, "general", MAX_TIMEOUT_MS)
    assert.equal(response.status, 200)
    assert.equal(fetchCalls, 1)
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

test("P3 proxy: fetch ignoring AbortSignal that resolves after deadline has body cancelled", async () => {
  const saved = { ...process.env }
  const originalFetch = globalThis.fetch
  let cancelCalls = 0
  try {
    process.env.GRITGRID_AI_API_URL = "https://backend.example.com"
    process.env.GRITGRID_AI_API_TOKEN = "general-token"
    delete process.env.GRITGRID_AI_APPROVER_TOKEN
    globalThis.fetch = (async () => {
      // Ignores the abort signal entirely and resolves late.
      await new Promise((resolve) => setTimeout(resolve, 80))
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(new TextEncoder().encode("{}")) },
          cancel() { cancelCalls += 1 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }) as typeof fetch
    const started = Date.now()
    await assert.rejects(
      proxyAiRequest("/tasks", { method: "POST" }, "general", 20),
      BackendOutcomeUnknownError,
    )
    assert.ok(Date.now() - started < 80, "deadline rejection must not wait for the loser")
    // Loser settles at ~80ms; its unread body must then be cancelled.
    await new Promise((resolve) => setTimeout(resolve, 160))
    assert.equal(cancelCalls, 1)
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

test("P3 browser: oversize JSON body read via owned reader is cancelled, read unavailable", async () => {
  const originalFetch = globalThis.fetch
  let cancelCalls = 0
  try {
    globalThis.fetch = (async () => new Response(
      new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new Uint8Array(2 * 1024 * 1024 + 1)) },
        cancel() { cancelCalls += 1 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch
    // json() would lock the stream and make cancel a no-op; the owned
    // reader is actually cancelled and the payload fails closed.
    await assert.rejects(aiClient.getTasks(),
      (e: unknown) => e instanceof AiApiError && e.status === 502)
    assert.equal(cancelCalls, 1)
    // Normal small JSON still parses through the reader path.
    globalThis.fetch = (async () => new Response(
      JSON.stringify([{ id: 1 }]),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch
    assert.deepEqual(await aiClient.getTasks(), [{ id: 1 }])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("browser client: non-abort body stream errors preserve status; mutation ambiguity unchanged", async () => {
  // Astra R130 (gritgrid-ai #70): readJsonPayload rethrew non-abort
  // stream errors (and getReader() sat outside try), collapsing a
  // status-known response to AiApiError status 0 and losing
  // 401/429+Retry-After/marked-503 semantics. A stream error now
  // yields a null payload, so the existing status rules decide.
  const originalFetch = globalThis.fetch
  const erroringBody = () =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"detail":"partial'))
        c.error(new TypeError("stream reset"))
      },
    })
  const streamError = (status: number, headers: Record<string, string> = {}) => {
    globalThis.fetch = (async () =>
      new Response(erroringBody(), {
        status,
        headers: { "Content-Type": "application/json", ...headers },
      })) as typeof fetch
  }
  try {
    // Definite read statuses survive a body stream error.
    streamError(401)
    await assert.rejects(aiClient.getTasks(),
      (e: unknown) => e instanceof AiApiError && e.status === 401
        && e.message === "AI backend returned 401"
        && classifyBackendFailure(e.status, e.message).kind === "session")
    streamError(429, { "Retry-After": "30" })
    await assert.rejects(aiClient.getTasks(),
      (e: unknown) => e instanceof AiApiError && e.status === 429
        && /retry after 30s/.test(e.message)
        && classifyBackendFailure(e.status, e.message).kind === "rate-limited")
    streamError(503)
    await assert.rejects(aiClient.getTasks(),
      (e: unknown) => e instanceof AiApiError && e.status === 503
        && e.message === "AI backend returned 503")
    // Definite mutation 401 is not outcome-unknown.
    streamError(401)
    await assert.rejects(aiClient.createTask({ title: "x" } as never),
      (e: unknown) => e instanceof AiApiError && e.status === 401
        && !/outcome is unknown/.test(e.message))
    // Ambiguous post-forward mutation failures stay outcome-unknown
    // at 504, with no retry-after invitation, stream error or not.
    for (const status of [429, 503]) {
      streamError(status, { "Retry-After": "30" })
      await assert.rejects(aiClient.createTask({ title: "x" } as never),
        (e: unknown) => e instanceof AiApiError && e.status === 504
          && /outcome is unknown/.test(e.message) && /do not resubmit/.test(e.message)
          && !/retry after/i.test(e.message),
        String(status))
    }
    // Explicitly pre-forward (never forwarded) mutation 503 keeps its
    // original status and never becomes outcome-unknown.
    streamError(503, { "X-Workbench-Pre-Forward": "backend-config" })
    await assert.rejects(aiClient.createTask({ title: "x" } as never),
      (e: unknown) => e instanceof AiApiError && e.status === 503
        && e.message === "AI backend returned 503"
        && !/outcome is unknown|do not resubmit/.test(e.message))
    // Stream error on a 2xx: mutation may be persisted (outcome
    // unknown), read is unavailable — never a typed success.
    streamError(201)
    await assert.rejects(aiClient.createTask({ title: "x" } as never),
      (e: unknown) => e instanceof AiApiError && e.status === 504
        && /outcome is unknown/.test(e.message))
    streamError(200)
    await assert.rejects(aiClient.getTasks(),
      (e: unknown) => e instanceof AiApiError && e.status === 502)
    // getReader() itself throwing (locked stream) is inside the try:
    // same status preservation, not status 0.
    globalThis.fetch = (async () => {
      const response = new Response(erroringBody(), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      })
      response.body!.getReader() // lock it: client getReader() throws
      return response
    }) as typeof fetch
    await assert.rejects(aiClient.getTasks(),
      (e: unknown) => e instanceof AiApiError && e.status === 401)
    globalThis.fetch = (async () => {
      const response = new Response(erroringBody(), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      })
      response.body!.getReader()
      return response
    }) as typeof fetch
    await assert.rejects(aiClient.createTask({ title: "x" } as never),
      (e: unknown) => e instanceof AiApiError && e.status === 504
        && /outcome is unknown/.test(e.message))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("proxy: non-abort upstream body failures preserve known status (server leg)", async () => {
  // GPT P2 on gritgrid-workbench #46: proxyAiRequest rethrew
  // non-abort body read errors (getReader outside try), collapsing
  // a status-known upstream response to outcome-unknown (mutation)
  // or unreachable (read). The browser cannot restore semantics
  // the server proxy discarded. Now the body is discarded and the
  // preserved status (+ clamped read 429 Retry-After) reaches the
  // route, whose malformed-body rules decide: mutation 5xx/408/429
  // and malformed 2xx stay outcome-unknown there, 401 stays the
  // definite backend-auth diagnostic. Upstream headers beyond
  // content-type / clamped Retry-After are never copied — an
  // upstream pre-forward marker cannot spoof pre-forward.
  const saved = { ...process.env }
  process.env.GRITGRID_AI_API_URL = "https://backend.example.com"
  process.env.GRITGRID_AI_API_TOKEN = "general-dummy"
  delete process.env.GRITGRID_AI_APPROVER_TOKEN
  const originalFetch = globalThis.fetch
  const erroringBody = () =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"detail":"partial'))
        c.error(new TypeError("stream reset"))
      },
    })
  const respond = (
    status: number,
    headers: Record<string, string> = {},
    locked = false,
  ) => {
    globalThis.fetch = (async () => {
      const response = new Response(erroringBody(), {
        status,
        headers: { "Content-Type": "application/json", "Set-Cookie": "x=1", ...headers },
      })
      if (locked) response.body!.getReader()
      return response
    }) as typeof fetch
  }
  try {
    for (const locked of [false, true]) {
      const mode = locked ? "getReader-throws" : "stream-error"
      // Definite statuses survive, body discarded, no header leakage.
      respond(401, {}, locked)
      let response = await proxyAiRequest("/tasks", {}, "general")
      assert.equal(response.status, 401, mode)
      assert.equal(await response.text(), "", mode)
      assert.equal(response.headers.get("set-cookie"), null, mode)
      respond(401, {}, locked)
      response = await proxyAiRequest("/tasks", { method: "POST" }, "general")
      assert.equal(response.status, 401, `mutation 401 ${mode}`)
      respond(409, {}, locked)
      response = await proxyAiRequest("/tasks/1/execute", { method: "POST" }, "general")
      assert.equal(response.status, 409, `mutation 409 ${mode}`)
      // Read 429 keeps clamped Retry-After; garbage is dropped.
      respond(429, { "Retry-After": "30" }, locked)
      response = await proxyAiRequest("/tasks", {}, "general")
      assert.equal(response.status, 429, mode)
      assert.equal(response.headers.get("retry-after"), "30", mode)
      respond(429, { "Retry-After": "soon" }, locked)
      response = await proxyAiRequest("/tasks", {}, "general")
      assert.equal(response.headers.get("retry-after"), null, mode)
      // Ambiguous mutation statuses are preserved at this leg so the
      // route maps them to outcome-unknown; the upstream pre-forward
      // marker is dropped, never copied.
      for (const status of [429, 503]) {
        respond(status, { "Retry-After": "30", "X-Workbench-Pre-Forward": "backend-config" }, locked)
        response = await proxyAiRequest("/tasks", { method: "POST" }, "general")
        assert.equal(response.status, status, `mutation ${status} ${mode}`)
        assert.equal(response.headers.get("x-workbench-pre-forward"), null, mode)
        assert.equal(await response.text(), "", mode)
      }
      respond(503, { "X-Workbench-Pre-Forward": "backend-config" }, locked)
      response = await proxyAiRequest("/tasks", {}, "general")
      assert.equal(response.status, 503, mode)
      assert.equal(response.headers.get("x-workbench-pre-forward"), null, mode)
      // Malformed 2xx: preserved empty body, route decides
      // (mutation outcome-unknown, read unavailable).
      respond(201, {}, locked)
      response = await proxyAiRequest("/tasks", { method: "POST" }, "general")
      assert.equal(response.status, 201, mode)
      assert.equal(await response.text(), "", mode)
      respond(200, {}, locked)
      response = await proxyAiRequest("/tasks", {}, "general")
      assert.equal(response.status, 200, mode)
      assert.equal(await response.text(), "", mode)
    }
    // Oversize bodies (declared or actual) preserve status the same
    // way instead of collapsing to outcome-unknown/unreachable.
    globalThis.fetch = (async () => new Response("{}", {
      status: 401,
      headers: { "Content-Type": "application/json", "Content-Length": String(2 * 1024 * 1024) },
    })) as typeof fetch
    let response = await proxyAiRequest("/tasks", { method: "POST" }, "general")
    assert.equal(response.status, 401, "declared oversize mutation 401")
    globalThis.fetch = (async () => new Response("{}", {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(3 * 1024 * 1024),
        "Retry-After": "45",
      },
    })) as typeof fetch
    response = await proxyAiRequest("/tasks", {}, "general")
    assert.equal(response.status, 429, "declared oversize read 429")
    assert.equal(response.headers.get("retry-after"), "45")
    globalThis.fetch = (async () => new Response(
      new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new Uint8Array(1024 * 1024 + 1)) },
      }),
      { status: 409, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch
    response = await proxyAiRequest("/tasks/1/execute", { method: "POST" }, "general")
    assert.equal(response.status, 409, "actual oversize mutation 409")
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})

test("proxy: deadline/caller abort on body still timeout/ambiguity; abort during cancel does not collapse status", async () => {
  const saved = { ...process.env }
  process.env.GRITGRID_AI_API_URL = "https://backend.example.com"
  process.env.GRITGRID_AI_API_TOKEN = "general-dummy"
  delete process.env.GRITGRID_AI_APPROVER_TOKEN
  const originalFetch = globalThis.fetch
  const { BackendTimeoutError } = await import("../lib/ai/client.ts")
  try {
    // Stalled body, deadline fires: actual abort follows the
    // timeout/ambiguity path even though the status was known.
    const stalled = (status: number) => {
      globalThis.fetch = (async () => new Response(
        new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(new TextEncoder().encode('{"detail":"partial')) },
        }),
        { status, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch
    }
    stalled(401)
    await assert.rejects(
      proxyAiRequest("/tasks", { method: "POST" }, "general", 40),
      BackendOutcomeUnknownError,
    )
    stalled(401)
    await assert.rejects(
      proxyAiRequest("/tasks", {}, "general", 40),
      BackendTimeoutError,
    )
    // Caller abort mid-body likewise.
    stalled(401)
    const caller = new AbortController()
    const pending = proxyAiRequest(
      "/tasks", { method: "POST", signal: caller.signal }, "general", 60_000,
    )
    setTimeout(() => caller.abort(), 10)
    await assert.rejects(pending, BackendOutcomeUnknownError)
    // Abort race (Astra P3): abort state is captured before the
    // bounded cancel await, so an abort landing during cancellation
    // of an already-failed/oversize body does not retroactively
    // collapse the known status. The stream's cancel aborts the
    // caller; the oversize 409 must still be preserved.
    const raceCaller = new AbortController()
    globalThis.fetch = (async () => new Response(
      new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new Uint8Array(1024 * 1024 + 1)) },
        cancel() { raceCaller.abort() },
      }),
      { status: 409, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch
    const response = await proxyAiRequest(
      "/tasks/1/execute",
      { method: "POST", signal: raceCaller.signal },
      "general",
      60_000,
    )
    assert.equal(response.status, 409)
    // Browser leg pins the same capture-before-cancel ordering.
    const client = readFileSync(new URL("../lib/ai/client.ts", import.meta.url), "utf8")
    const browserSection = client.slice(0, client.indexOf("export async function proxyAiRequest"))
    const captureAt = browserSection.indexOf("const abortedAtFailure = signal.aborted")
    const cancelAt = browserSection.indexOf("await cancelBounded(() => reader.cancel())", captureAt)
    assert.ok(captureAt > -1 && cancelAt > captureAt, "browser abort capture precedes cancel await")
  } finally {
    globalThis.fetch = originalFetch
    process.env = saved
  }
})
