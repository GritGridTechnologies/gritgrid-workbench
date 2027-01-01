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
  for (const path of ["/", "/dashboard", "/tasks/a.b", "/tasks/TASK-1.2", "/apiary", "/apis", "/login-help"]) {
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
})

test("session verification: success, failure, malformed, hang all fail closed", async () => {
  const base = {
    requestOrigin: "https://workbench.gritgrid.in",
    configuredBaseUrl: "https://workbench.gritgrid.in",
    sessionCookieValue: "tok123",
  }
  let seenUrl = ""
  let seenCookie = ""
  const ok = await verifySessionCookie({
    ...base,
    fetchFn: async (url, init) => {
      seenUrl = url
      seenCookie = init.headers.cookie
      return { ok: true, json: async () => ({ user: { id: "u1" } }) }
    },
  })
  assert.equal(ok, true)
  assert.equal(seenUrl, "https://workbench.gritgrid.in/api/auth/session")
  assert.equal(seenCookie, "gg_session=tok123")

  for (const fetchFn of [
    async () => ({ ok: false, json: async () => ({ user: { id: "u1" } }) }),
    async () => ({ ok: true, json: async () => ({ user: null }) }),
    async () => ({ ok: true, json: async () => ({ user: "u1" }) }),
    async () => ({ ok: true, json: async () => { throw new Error("bad json") } }),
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
      return { ok: true, json: async () => ({ user: { id: "u1" } }) }
    },
  })
  assert.equal(spoofed, false)
  assert.equal(called, false)
})
