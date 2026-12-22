import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"
import {
  WORKBENCH_ROUTES,
  deriveBackendStatus,
  listHeading,
  metricDisplay,
  resourceState,
  routeForView,
  safeLoginError,
  validateLogin,
  viewForPathname,
} from "../lib/workbench-ui-state.ts"
import { CONTENT_SECURITY_POLICY, SECURITY_HEADERS } from "../lib/security-headers.ts"

/* Routing / deep links */

test("every required view has a stable canonical route", () => {
  const paths = Object.fromEntries(WORKBENCH_ROUTES.map((route) => [route.view, route.path]))
  assert.equal(paths.Dashboard, "/dashboard")
  assert.equal(paths.Agents, "/agents")
  assert.equal(paths.Tasks, "/tasks")
  assert.equal(paths.Approvals, "/approvals")
  assert.equal(paths.Workflows, "/workflows")
  assert.equal(paths.CEO, "/ceo")
  assert.equal(new Set(WORKBENCH_ROUTES.map((route) => route.path)).size, WORKBENCH_ROUTES.length)
  for (const route of WORKBENCH_ROUTES) assert.equal(routeForView(route.view), route)
})

test("deep links and refresh resolve pathname to view; unknown routes 404", () => {
  assert.equal(viewForPathname("/"), "Dashboard")
  assert.equal(viewForPathname("/dashboard"), "Dashboard")
  assert.equal(viewForPathname("/agents"), "Agents")
  assert.equal(viewForPathname("/tasks"), "Tasks")
  assert.equal(viewForPathname("/tasks/task-123"), "Tasks")
  assert.equal(viewForPathname("/approvals/"), "Approvals")
  assert.equal(viewForPathname("/workflows"), "Workflows")
  assert.equal(viewForPathname("/ceo"), "CEO")
  for (const unknown of ["/nope", "/agent", "/tasks/a/b", "/dashboard/extra", "", null, undefined]) {
    assert.equal(viewForPathname(unknown), null, String(unknown))
  }
})

test("route page files exist for each stable URL plus a useful 404", () => {
  for (const route of WORKBENCH_ROUTES) {
    const file = new URL(`../app${route.path}/page.tsx`, import.meta.url)
    assert.ok(existsSync(file), route.path)
    assert.match(readFileSync(file, "utf8"), new RegExp(`view="${route.view}"`))
  }
  const notFound = readFileSync(new URL("../app/not-found.tsx", import.meta.url), "utf8")
  assert.match(notFound, /PAGE NOT FOUND/)
  assert.match(notFound, /WORKBENCH_ROUTES/)
})

test("navigation uses real links so back/forward works", () => {
  const dashboard = readFileSync(
    new URL("../components/workbench/workforce-dashboard.tsx", import.meta.url),
    "utf8",
  )
  assert.match(dashboard, /<Link key=\{label\} href=\{routeForView\(label\)\.path\}/)
  assert.match(dashboard, /aria-current=\{view === label \? "page" : undefined\}/)
  assert.doesNotMatch(dashboard, /setView/)
})

/* Status consistency */

test("status: loading until first load settles, never ready or down early", () => {
  assert.equal(
    deriveBackendStatus({ loading: true, healthOk: null, protectedLoaded: 0, protectedFailed: 0, guestRestricted: false }).state,
    "loading",
  )
  assert.equal(
    deriveBackendStatus({ loading: false, healthOk: null, protectedLoaded: 3, protectedFailed: 0, guestRestricted: false }).state,
    "loading",
  )
})

test("status: healthy requires health AND protected data", () => {
  assert.equal(
    deriveBackendStatus({ loading: false, healthOk: true, protectedLoaded: 8, protectedFailed: 0, guestRestricted: false }).state,
    "healthy",
  )
  // Health alone is not proof protected data is available.
  const guest = deriveBackendStatus({ loading: false, healthOk: true, protectedLoaded: 0, protectedFailed: 8, guestRestricted: true })
  assert.equal(guest.state, "degraded")
  assert.match(guest.label, /Sign in/)
  const dataDown = deriveBackendStatus({ loading: false, healthOk: true, protectedLoaded: 0, protectedFailed: 8, guestRestricted: false })
  assert.equal(dataDown.state, "unavailable")
})

test("status: partial failure is degraded; health failure is unavailable", () => {
  assert.equal(
    deriveBackendStatus({ loading: false, healthOk: true, protectedLoaded: 6, protectedFailed: 2, guestRestricted: false }).state,
    "degraded",
  )
  assert.equal(
    deriveBackendStatus({ loading: false, healthOk: false, protectedLoaded: 8, protectedFailed: 0, guestRestricted: false }).state,
    "unavailable",
  )
})

/* Honest empty / error states */

test("resource state distinguishes loading, guest, unavailable, failure, ready", () => {
  assert.equal(resourceState({ loading: true, errorStatus: null }), "loading")
  assert.equal(resourceState({ loading: false, errorStatus: null }), "ready")
  assert.equal(resourceState({ loading: false, errorStatus: 401 }), "guest-restricted")
  assert.equal(resourceState({ loading: false, errorStatus: 403 }), "guest-restricted")
  assert.equal(resourceState({ loading: false, errorStatus: 502 }), "unavailable")
  assert.equal(resourceState({ loading: false, errorStatus: 503 }), "unavailable")
  assert.equal(resourceState({ loading: false, errorStatus: 0 }), "unavailable")
  assert.equal(resourceState({ loading: false, errorStatus: 500 }), "failed")
  assert.equal(resourceState({ loading: false, errorStatus: 404 }), "failed")
})

test("metrics never show zero unless data loaded; true zero still shows", () => {
  assert.equal(metricDisplay("ready", 0), "0")
  assert.equal(metricDisplay("ready", 7), "7")
  assert.equal(metricDisplay("loading", 0), "…")
  assert.equal(metricDisplay("guest-restricted", 0), "—")
  assert.equal(metricDisplay("unavailable", 0), "—")
  assert.equal(metricDisplay("failed", 0), "—")
  assert.equal(metricDisplay("ready", undefined), "—")
})

test("list headings never claim emptiness while loading or restricted", () => {
  assert.equal(listHeading("loading", 0, "tasks"), "Loading tasks…")
  assert.equal(listHeading("guest-restricted", 0, "tasks"), "Tasks require sign-in")
  assert.equal(listHeading("unavailable", 0, "tasks"), "Tasks unavailable")
  assert.equal(listHeading("ready", 0, "tasks"), "No tasks yet")
  assert.equal(listHeading("ready", 3, "tasks"), "3 tasks")
})

/* Login polish */

test("login validation disables empty/invalid submit, reports inline errors", () => {
  assert.equal(validateLogin("", "").canSubmit, false)
  assert.equal(validateLogin("user@example.com", "").canSubmit, false)
  assert.equal(validateLogin("", "secret").canSubmit, false)
  assert.equal(validateLogin("not-an-email", "secret").canSubmit, false)
  assert.equal(validateLogin("user@example.com", "secret").canSubmit, true)
  // No nagging errors before typing/attempt.
  assert.equal(validateLogin("", "").emailError, null)
  assert.equal(validateLogin("", "", true).emailError, "Enter your email address.")
  assert.equal(validateLogin("bad", "x").emailError, "Enter a valid email address.")
  assert.equal(validateLogin("user@example.com", "", true).passwordError, "Enter your password.")
})

test("login errors are safe and generic", () => {
  assert.equal(safeLoginError(401), "Email or password is incorrect.")
  assert.equal(safeLoginError(403), "Email or password is incorrect.")
  assert.match(safeLoginError(429), /Too many/)
  assert.match(safeLoginError(503), /temporarily unavailable/)
  assert.match(safeLoginError(null), /Unable to sign in/)
})

test("login page has labels, password toggle, disabled submit, title", () => {
  const page = readFileSync(new URL("../app/login/page.tsx", import.meta.url), "utf8")
  assert.match(page, /htmlFor="login-email"/)
  assert.match(page, /htmlFor="login-password"/)
  assert.match(page, /aria-pressed=\{showPassword\}/)
  assert.match(page, /Show password/)
  assert.match(page, /disabled=\{busy \|\| !validation\.canSubmit\}/)
  assert.match(page, /aria-describedby/)
  assert.doesNotMatch(page, /loginError\.message/)
  const layout = readFileSync(new URL("../app/login/layout.tsx", import.meta.url), "utf8")
  assert.match(layout, /title: "Sign in"/)
})

/* Security headers */

test("security headers cover CSP, nosniff, referrer, framing and HSTS", () => {
  const headers = Object.fromEntries(SECURITY_HEADERS.map((header) => [header.key, header.value]))
  assert.equal(headers["X-Content-Type-Options"], "nosniff")
  assert.equal(headers["Referrer-Policy"], "strict-origin-when-cross-origin")
  assert.equal(headers["X-Frame-Options"], "DENY")
  assert.match(headers["Strict-Transport-Security"], /max-age=63072000/)
  assert.match(headers["Strict-Transport-Security"], /includeSubDomains/)
  assert.equal(headers["Content-Security-Policy"], CONTENT_SECURITY_POLICY)
  for (const directive of [
    "default-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ]) {
    assert.ok(CONTENT_SECURITY_POLICY.includes(directive), directive)
  }
  // Documented Next.js / Vercel Analytics exceptions only.
  assert.ok(CONTENT_SECURITY_POLICY.includes("https://va.vercel-scripts.com"))
  assert.ok(!CONTENT_SECURITY_POLICY.includes("'unsafe-eval'"))
})

test("next.config applies security headers to all routes", () => {
  const config = readFileSync(new URL("../next.config.ts", import.meta.url), "utf8")
  assert.match(config, /SECURITY_HEADERS/)
  assert.match(config, /source: "\/:path\*"/)
})
