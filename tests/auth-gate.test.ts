import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  AUTH_GATE_MATCHER,
  authGateDecision,
  authGateMatcherMatches,
  isPublicAuthPath,
  isTrustedRequestOrigin,
  loginRedirectPath,
  PUBLIC_AUTH_PATHS,
  sessionCookieHeader,
  SESSION_VERIFY_TIMEOUT_MS,
  verifySessionCookie,
} from "../lib/auth-gate.ts"

const PROTECTED = [
  "/",
  "/dashboard",
  "/agents",
  "/approvals",
  "/artifacts",
  "/ceo",
  "/pending",
  "/providers",
  "/tasks",
  "/tasks/TASK-1",
  "/workflows",
]

test("only account-entry pages are public", () => {
  for (const path of PUBLIC_AUTH_PATHS) assert.equal(isPublicAuthPath(path), true, path)
  assert.equal(isPublicAuthPath("/login/"), true)
  for (const path of PROTECTED) assert.equal(isPublicAuthPath(path), false, path)
  // Prefix lookalikes are not public.
  assert.equal(isPublicAuthPath("/login-help"), false)
  assert.equal(isPublicAuthPath("/signup/extra"), false)
  assert.equal(isPublicAuthPath("/reset-passwordx"), false)
})

test("signed-out entry redirects to login, never the dashboard shell", () => {
  for (const pathname of PROTECTED) {
    const decision = authGateDecision({ pathname, hasSessionCookie: false, sessionValid: null })
    assert.equal(decision.action, "redirect-login", pathname)
    if (decision.action === "redirect-login") {
      assert.ok(decision.location.startsWith("/login?next="), decision.location)
    }
  }
  // Root entry lands back on the dashboard after sign-in.
  assert.equal(loginRedirectPath("/"), "/login?next=%2Fdashboard")
  assert.equal(loginRedirectPath("/tasks", "?q=1"), "/login?next=%2Ftasks%3Fq%3D1")
})

test("cookie presence alone never allows a protected page", () => {
  // Forged/expired/unverified session: server check said no, or did not run.
  for (const sessionValid of [false, null] as const) {
    const decision = authGateDecision({
      pathname: "/dashboard",
      hasSessionCookie: true,
      sessionValid,
    })
    assert.equal(decision.action, "redirect-login")
  }
})

test("server-verified session allows protected pages", () => {
  for (const pathname of PROTECTED) {
    assert.deepEqual(
      authGateDecision({ pathname, hasSessionCookie: true, sessionValid: true }),
      { action: "allow" },
      pathname,
    )
  }
})

test("public pages stay reachable signed out and signed in", () => {
  for (const pathname of PUBLIC_AUTH_PATHS) {
    assert.deepEqual(
      authGateDecision({ pathname, hasSessionCookie: false, sessionValid: null }),
      { action: "allow" },
      pathname,
    )
    assert.deepEqual(
      authGateDecision({ pathname, hasSessionCookie: true, sessionValid: true }),
      { action: "allow" },
      pathname,
    )
  }
})


test("matcher gates dotted segments and api-prefixed pages, skips static/api", () => {
  // Dotted dynamic segments and api* page prefixes must run the gate:
  // an earlier `.*\..*` / `(?!api)` matcher let them render signed out.
  for (const path of ["/", "/dashboard", "/tasks/a.b", "/tasks/TASK-1.2", "/apiary", "/apis", "/login-help",
    // Static-suffix lookalikes must not skip the gate (Buchiki/Astra).
    "/tasks/a.png", "/dashboard.json", "/tasks/report.pdf", "/approvals/list.txt",
    "/ceo/data.xml", "/nested/logo.svg", "/tasks/styles.css"]) {
    assert.equal(authGateMatcherMatches(path), true, path)
  }
  for (const path of [
    "/api/auth/session",
    "/api",
    "/_next/static/chunk.js",
    "/_next/image",
    "/favicon.ico",
    "/favicon.svg",
    "/logo.png",
    "/styles.css",
    "/font.woff2",
  ]) {
    assert.equal(authGateMatcherMatches(path), false, path)
  }
  // Dotted protected paths still redirect signed out.
  assert.equal(
    authGateDecision({ pathname: "/tasks/a.b", hasSessionCookie: false, sessionValid: null }).action,
    "redirect-login",
  )
})

test("middleware matcher literal stays in sync with AUTH_GATE_MATCHER", () => {
  const middleware = readFileSync(new URL("../middleware.ts", import.meta.url), "utf8")
  assert.ok(middleware.includes(JSON.stringify(AUTH_GATE_MATCHER)), "matcher literal drifted")
})

test("session verification forwards only the session cookie, with a timeout", () => {
  assert.equal(sessionCookieHeader("abc123"), "gg_session=abc123")
  assert.equal(sessionCookieHeader("a b;c=d"), "gg_session=a%20b%3Bc%3Dd")
  assert.ok(SESSION_VERIFY_TIMEOUT_MS > 0 && SESSION_VERIFY_TIMEOUT_MS <= 5000)
})

test("session cookie is sent only to the configured origin", () => {
  assert.equal(isTrustedRequestOrigin("https://workbench.gritgrid.in", "https://workbench.gritgrid.in"), true)
  assert.equal(isTrustedRequestOrigin("https://evil.example", "https://workbench.gritgrid.in"), false)
  assert.equal(isTrustedRequestOrigin("http://workbench.gritgrid.in", "https://workbench.gritgrid.in"), false)
  // Unparseable configured value fails closed; unset is local/preview.
  assert.equal(isTrustedRequestOrigin("https://workbench.gritgrid.in", "not a url"), false)
  assert.equal(isTrustedRequestOrigin("http://localhost:3000", undefined), true)
  assert.equal(isTrustedRequestOrigin("http://localhost:3000", ""), true)
  // Production with missing/empty WORKBENCH_BASE_URL fails closed.
  assert.equal(isTrustedRequestOrigin("https://workbench.gritgrid.in", undefined, "production"), false)
  assert.equal(isTrustedRequestOrigin("https://workbench.gritgrid.in", "", "production"), false)
  assert.equal(isTrustedRequestOrigin("https://workbench.gritgrid.in", "  ", "production"), false)
  assert.equal(isTrustedRequestOrigin("https://workbench.gritgrid.in", "https://workbench.gritgrid.in", "production"), true)
})

test("session verification: success, failure, malformed, hang all fail closed", async () => {
  const base = {
    requestOrigin: "https://workbench.gritgrid.in",
    configuredBaseUrl: "https://workbench.gritgrid.in",
    sessionCookieValue: "tok123",
  }
  let seenUrl = ""
  let seenCookie = ""
  let seenRedirect = ""
  const ok = await verifySessionCookie({
    ...base,
    fetchFn: async (url, init) => {
      seenUrl = url
      seenCookie = init.headers.cookie
      seenRedirect = init.redirect
      return { ok: true, status: 200, json: async () => ({ user: { id: "u1" } }) }
    },
  })
  assert.equal(ok, true)
  assert.equal(seenUrl, "https://workbench.gritgrid.in/api/auth/session")
  assert.equal(seenCookie, "gg_session=tok123")
  assert.equal(seenRedirect, "error")

  for (const fetchFn of [
    async () => ({ ok: false, status: 401, json: async () => ({ user: { id: "u1" } }) }),
    async () => ({ ok: true, status: 200, json: async () => ({ user: null }) }),
    async () => ({ ok: true, status: 200, json: async () => ({ user: "u1" }) }),
    async () => ({ ok: true, status: 200, json: async () => { throw new Error("bad json") } }),
    async () => { throw new Error("network down") },
  ]) {
    assert.equal(await verifySessionCookie({ ...base, fetchFn }), false)
  }

  // Hung auth endpoint: abort timeout fails closed, does not hang.
  const hung = await verifySessionCookie({
    ...base,
    timeoutMs: 20,
    fetchFn: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")))
      }),
  })
  assert.equal(hung, false)

  // Untrusted origin: cookie is never sent (fetch not called).
  let called = false
  const spoofed = await verifySessionCookie({
    ...base,
    requestOrigin: "https://evil.example",
    fetchFn: async () => {
      called = true
      return { ok: true, status: 200, json: async () => ({ user: { id: "u1" } }) }
    },
  })
  assert.equal(spoofed, false)
  assert.equal(called, false)
})

test("session verification: strict user.id, exact 200, prod base-url fail-closed", async () => {
  const base = {
    requestOrigin: "https://workbench.gritgrid.in",
    configuredBaseUrl: "https://workbench.gritgrid.in",
    sessionCookieValue: "tok123",
  }
  const payloads: unknown[] = [
    { user: [] }, { user: {} }, { user: { id: "" } }, { user: { id: "  " } },
    { user: { id: 123 } }, { user: { id: null } }, { user: { name: "x" } },
    null, [], "u1",
  ]
  for (const payload of payloads) {
    assert.equal(await verifySessionCookie({
      ...base,
      fetchFn: async () => ({ ok: true, status: 200, json: async () => payload }),
    }), false, JSON.stringify(payload))
  }
  for (const status of [201, 204, 301, 302, 401, 500]) {
    assert.equal(await verifySessionCookie({
      ...base,
      fetchFn: async () => ({ ok: status < 300, status, json: async () => ({ user: { id: "u1" } }) }),
    }), false, String(status))
  }
  let called = false
  assert.equal(await verifySessionCookie({
    requestOrigin: "https://workbench.gritgrid.in",
    configuredBaseUrl: undefined,
    nodeEnv: "production",
    sessionCookieValue: "tok123",
    fetchFn: async () => {
      called = true
      return { ok: true, status: 200, json: async () => ({ user: { id: "u1" } }) }
    },
  }), false)
  assert.equal(called, false)
})

test("shared base-url validator: email links and middleware fail closed, no default", async () => {
  const { parseWorkbenchBaseUrl } = await import("../lib/base-url.ts")
  const { baseUrl, tryBaseUrl, emailMessages } = await import("../lib/email-core.ts")
  // Valid production origin (trailing slash normalised away).
  assert.equal(parseWorkbenchBaseUrl("https://workbench.gritgrid.in", "production"), "https://workbench.gritgrid.in")
  assert.equal(parseWorkbenchBaseUrl("https://workbench.gritgrid.in/", "production"), "https://workbench.gritgrid.in")
  for (const bad of [
    undefined, "", "  ", "not a url", "workbench.gritgrid.in",
    "http://workbench.gritgrid.in", // http in production
    "https://user:pass@workbench.gritgrid.in", // userinfo
    "https://workbench.gritgrid.in/app", // path
    "https://workbench.gritgrid.in/?x=1", "https://workbench.gritgrid.in/#frag",
    "https://localhost", "https://backend", // loopback / single-label in production
    "https://workbench.gritgrid.in:8443", // non-default port in production
    "javascript:alert(1)", "ftp://workbench.gritgrid.in",
    // IP literals are not public hostnames in production (GPT P2).
    "https://192.168.1.1", "https://10.0.0.5", "https://172.16.0.9",
    "https://169.254.169.254", // link-local / cloud metadata
    "https://127.0.0.2", "https://127.1", "https://0.0.0.0",
    "https://100.64.0.1", // CGNAT
    "https://192.0.2.1", "https://198.51.100.1", "https://203.0.113.1", // documentation
    "https://240.0.0.1", "https://255.255.255.255", // reserved / broadcast
    "https://8.8.8.8", // even public IPv4: DNS hostname only
    "https://[::1]", "https://[fe80::1]", "https://[fd00::1]",
    "https://[::ffff:192.168.1.1]", "https://[::ffff:c0a8:101]", // mapped
    "https://[2606:4700:4700::1111]", // public IPv6 also rejected
  ]) {
    assert.equal(parseWorkbenchBaseUrl(bad, "production"), null, String(bad))
  }
  // Local development: http loopback only.
  assert.equal(parseWorkbenchBaseUrl("http://localhost:3000", "development"), "http://localhost:3000")
  assert.equal(parseWorkbenchBaseUrl("http://127.0.0.1:3000", "development"), "http://127.0.0.1:3000")
  assert.equal(parseWorkbenchBaseUrl("http://evil.example.com", "development"), null)
  assert.equal(parseWorkbenchBaseUrl("https://backend", "development"), null)
  // Middleware trust check uses the same validator.
  assert.equal(isTrustedRequestOrigin("https://workbench.gritgrid.in", "https://user@workbench.gritgrid.in", "production"), false)
  assert.equal(isTrustedRequestOrigin("https://workbench.gritgrid.in", "https://workbench.gritgrid.in/app", "production"), false)
  assert.equal(isTrustedRequestOrigin("http://workbench.gritgrid.in", "http://workbench.gritgrid.in", "production"), false)
  // Email baseUrl: no silent canonical default; invalid throws.
  const saved = { ...process.env }
  try {
    Object.assign(process.env, { NODE_ENV: "production" })
    delete process.env.WORKBENCH_BASE_URL
    assert.equal(tryBaseUrl(), null)
    assert.throws(() => baseUrl(), /WORKBENCH_BASE_URL/)
    // Acceptance mail omits the link instead of a wrong-host one.
    assert.doesNotMatch(emailMessages.acceptance("A").text, /https?:\/\//)
    process.env.WORKBENCH_BASE_URL = "https://evil.example.com@workbench.gritgrid.in"
    assert.throws(() => baseUrl(), /WORKBENCH_BASE_URL/)
    process.env.WORKBENCH_BASE_URL = "https://workbench.gritgrid.in/"
    assert.equal(baseUrl(), "https://workbench.gritgrid.in")
    assert.match(emailMessages.acceptance("A").text, /https:\/\/workbench\.gritgrid\.in\/login/)
  } finally {
    process.env = saved
  }
})
