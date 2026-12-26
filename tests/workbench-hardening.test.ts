import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"
import {
  WORKBENCH_ROUTES,
  dashboardMetric,
  deriveBackendStatus,
  listHeading,
  metricDisplay,
  resourceCopy,
  resourceState,
  routeForView,
  safeLoginError,
  validateLogin,
  viewForPathname,
} from "../lib/workbench-ui-state.ts"
import { CONTENT_SECURITY_POLICY, SECURITY_HEADERS } from "../lib/security-headers.ts"
import { safeArtifactUrl } from "../lib/ceo-centre.ts"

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
  assert.match(page, /disabled=\{busy \|\| \(resetChallenge \? newPassword\.length < 10 : challenge \? code\.length !== 6 : !validation\.canSubmit\)\}/)
  assert.match(page, /verifyOtp/)
  assert.match(page, /href="\/signup"/)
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

/* Issue #8 review P1: resource views consume typed state end-to-end */

// The exact noun/empty-copy each dashboard view passes to resourceCopy.
const RESOURCE_VIEWS = [
  { noun: "agents", emptyTitle: "No agents are currently registered." },
  { noun: "tasks", emptyTitle: "No AI tasks yet." },
  { noun: "approvals", emptyTitle: "No approvals require your attention." },
  { noun: "artifacts", emptyTitle: "No artifacts have been created yet." },
  { noun: "providers", emptyTitle: "No provider data returned." },
  { noun: "workflows", emptyTitle: "No workflows yet." },
  { noun: "runs", emptyTitle: "No agent runs reported." },
  { noun: "events", emptyTitle: "No events reported." },
] as const

test("P1: 401/403 renders guest sign-in copy in every view, never unavailable/error", () => {
  for (const view of RESOURCE_VIEWS) {
    for (const errorStatus of [401, 403]) {
      const copy = resourceCopy({ loading: false, errorStatus, count: 0, ...view })
      assert.equal(copy.state, "guest-restricted", `${view.noun} ${errorStatus}`)
      assert.equal(copy.title, `Sign in to view ${view.noun}.`)
      assert.equal(copy.badge, "Sign in required")
      assert.match(copy.heading, /require sign-in/)
      for (const text of [copy.title, copy.detail, copy.heading, copy.badge]) {
        assert.doesNotMatch(text, /unavailable/i, `${view.noun}: ${text}`)
        assert.doesNotMatch(text, /unable to load/i, `${view.noun}: ${text}`)
        assert.doesNotMatch(text, /could not be loaded/i, `${view.noun}: ${text}`)
      }
    }
  }
})

test("P1: 502/503/network renders backend-unavailable; other failures render failed-request", () => {
  for (const view of RESOURCE_VIEWS) {
    for (const errorStatus of [502, 503, 504, 0]) {
      const copy = resourceCopy({ loading: false, errorStatus, count: 0, ...view })
      assert.equal(copy.state, "unavailable", `${view.noun} ${errorStatus}`)
      assert.match(copy.title, /unavailable/i)
      assert.equal(copy.badge, "Unavailable")
      assert.doesNotMatch(copy.title, /sign in/i)
    }
    for (const errorStatus of [500, 404, 422]) {
      const copy = resourceCopy({ loading: false, errorStatus, count: 0, ...view })
      assert.equal(copy.state, "failed", `${view.noun} ${errorStatus}`)
      assert.equal(copy.title, `Unable to load ${view.noun}.`)
      assert.equal(copy.badge, "Could not load")
    }
  }
})

test("P1: loading shows no count; loaded-empty alone shows zero / No … yet", () => {
  for (const view of RESOURCE_VIEWS) {
    const loading = resourceCopy({ loading: true, errorStatus: null, count: 0, ...view })
    assert.equal(loading.state, "loading")
    assert.equal(loading.badge, "Loading")
    assert.doesNotMatch(loading.title, /No .* yet/)
    const empty = resourceCopy({ loading: false, errorStatus: null, count: 0, ...view })
    assert.equal(empty.state, "ready")
    assert.equal(empty.title, view.emptyTitle)
    assert.equal(metricDisplay(empty.state, 0), "0")
    const loaded = resourceCopy({ loading: false, errorStatus: null, count: 3, ...view })
    assert.equal(loaded.badge, `3 ${view.noun}`)
  }
})

test("P1: approvals badge and dashboard fallback metrics share the classification", () => {
  const badge = (errorStatus: number | null, count = 0) =>
    resourceCopy({
      loading: false, errorStatus, count, noun: "approvals",
      emptyTitle: "No approvals require your attention.", readyBadge: `${count} pending`,
    }).badge
  assert.equal(badge(401), "Sign in required")
  assert.equal(badge(403), "Sign in required")
  assert.equal(badge(503), "Unavailable")
  assert.equal(badge(500), "Could not load")
  assert.equal(badge(null, 0), "0 pending")
  assert.equal(badge(null, 2), "2 pending")
  // Fallback metric: status failed, fallback list decides; both guest => dash.
  assert.equal(dashboardMetric({ loading: false, metric: undefined, statusErrorStatus: 401, fallback: 0, fallbackErrorStatus: 401 }), "—")
  assert.equal(dashboardMetric({ loading: false, metric: undefined, statusErrorStatus: 503, fallback: 0, fallbackErrorStatus: 0 }), "—")
  assert.equal(dashboardMetric({ loading: false, metric: undefined, statusErrorStatus: 401, fallback: 0, fallbackErrorStatus: null }), "0")
  assert.equal(dashboardMetric({ loading: false, metric: 5, statusErrorStatus: null, fallback: 9, fallbackErrorStatus: null }), "5")
  assert.equal(dashboardMetric({ loading: false, metric: 0, statusErrorStatus: null }), "0")
  assert.equal(dashboardMetric({ loading: true, metric: undefined, statusErrorStatus: null, fallback: 0, fallbackErrorStatus: null }), "…")
  assert.equal(dashboardMetric({ loading: false, metric: undefined, statusErrorStatus: null }), "—")
})

test("P1 wiring: dashboard passes typed errorStatus to every view, no boolean resource errors", () => {
  const dashboard = readFileSync(
    new URL("../components/workbench/workforce-dashboard.tsx", import.meta.url),
    "utf8",
  )
  assert.doesNotMatch(dashboard, /resourceErrors/)
  assert.doesNotMatch(dashboard, /error: boolean/)
  assert.doesNotMatch(dashboard, /Error: boolean/)
  for (const wiring of [
    /<Agents [\s\S]{0,400}?errorStatus=\{resourceErrorStatuses\.agents/,
    /<Tasks [\s\S]{0,400}?errorStatus=\{resourceErrorStatuses\.tasks/,
    /<Approvals [\s\S]{0,400}?errorStatus=\{resourceErrorStatuses\.approvals/,
    /<Artifacts [\s\S]{0,400}?errorStatus=\{resourceErrorStatuses\.artifacts/,
    /<Providers [\s\S]{0,400}?errorStatus=\{resourceErrorStatuses\.providers/,
    /tasksErrorStatus=\{resourceErrorStatuses\.tasks/,
    /runsErrorStatus=\{resourceErrorStatuses\.runs/,
    /eventsErrorStatus=\{resourceErrorStatuses\.events/,
    /approvalsState === "ready" && approvals\.length > 0/,
    /resourceCopy\(\{ loading, errorStatus, count: agents\.length, noun: "agents"/,
    /resourceCopy\(\{ loading, errorStatus, count: approvals\.length, noun: "approvals"/,
    /dashboardMetric\(/,
    /metricDisplay\(agentsState/,
    /metricDisplay\(providersState/,
  ]) {
    assert.match(dashboard, wiring, String(wiring))
  }
  // No view hardcodes generic guest-mislabelling error copy any more.
  for (const stale of [
    "Unable to load agents", "Unable to load tasks", "Unable to load approvals",
    "Unable to load artifacts", "Unable to load providers", "Unable to load workflows",
    "Task data unavailable", "Workflow data unavailable",
  ]) {
    assert.ok(!dashboard.includes(stale), stale)
  }
})

/* Issue #8 review P2: artifact image origin policy */

test("P2: artifact URLs are HTTPS-only arbitrary-host by documented constraint", () => {
  // No fixed storage/CDN host exists in this repo; provider-reported
  // HTTPS URLs on any host remain valid so previews do not break.
  assert.equal(safeArtifactUrl("https://cdn.example.com/a.png"), "https://cdn.example.com/a.png")
  assert.equal(safeArtifactUrl("https://storage.other-provider.example/x/y.jpg?sig=abc"), "https://storage.other-provider.example/x/y.jpg?sig=abc")
  for (const bad of [
    null, undefined, "", "http://example.com/a.png", "javascript:alert(1)",
    "data:image/png;base64,AAAA", "ftp://x/y", "/local/path", "//example.com/a.png",
    "https://user:pass@example.com/a.png", "https://exa mple.com/a.png",
  ]) {
    assert.equal(safeArtifactUrl(bad), null, String(bad))
  }
  // CSP matches the policy exactly: https: images, nothing broader.
  assert.ok(CONTENT_SECURITY_POLICY.includes("img-src 'self' data: blob: https:"))
  assert.ok(!CONTENT_SECURITY_POLICY.includes("img-src *"))
  assert.ok(!/img-src[^;]*http:/.test(CONTENT_SECURITY_POLICY))
  const dashboard = readFileSync(
    new URL("../components/workbench/workforce-dashboard.tsx", import.meta.url),
    "utf8",
  )
  assert.match(dashboard, /referrerPolicy="no-referrer"/)
})

test("transient refresh failure preserves previously loaded data (owner live test)", () => {
  const stale = resourceCopy({ loading: false, errorStatus: 504, count: 38, noun: "tasks" })
  assert.equal(stale.state, "ready")
  assert.equal(stale.stale, true)
  assert.match(stale.detail, /last loaded tasks/)
  // No retained data: still honest unavailable, never a false empty.
  const empty = resourceCopy({ loading: false, errorStatus: 504, count: 0, noun: "tasks" })
  assert.equal(empty.state, "unavailable")
  // Auth failure never shows retained protected data.
  const guest = resourceCopy({ loading: false, errorStatus: 401, count: 38, noun: "tasks" })
  assert.equal(guest.state, "guest-restricted")
  // Dashboard metrics keep retained values on transient failure.
  assert.equal(dashboardMetric({ loading: false, metric: 38, statusErrorStatus: 504 }), "38")
  assert.equal(dashboardMetric({ loading: false, metric: undefined, statusErrorStatus: 504, fallback: 12, fallbackErrorStatus: 0 }), "12")
  assert.equal(dashboardMetric({ loading: false, metric: 38, statusErrorStatus: 401 }), "—")
})
