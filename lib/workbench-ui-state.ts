/**
 * Pure, dependency-free UI state for the Workbench (issue #8 Phase 1):
 * stable routes, one backend-status source of truth, honest
 * loading/unavailable-vs-zero rendering, and login validation.
 * No secrets or environment values here; unit-tested with node:test.
 */

export type WorkbenchView =
  | "Dashboard"
  | "CEO"
  | "Agents"
  | "Tasks"
  | "Workflows"
  | "Approvals"
  | "Artifacts"
  | "Providers"

export interface WorkbenchRoute {
  view: WorkbenchView
  /** Canonical stable URL for the view. */
  path: string
  label: string
  title: string
}

/**
 * Canonical route for every Workbench view. `/` remains the dashboard
 * entry point for compatibility; `/dashboard` is its stable alias.
 * Navigation uses these paths with next/link so browser back/forward,
 * refresh and deep links all resolve through the App Router.
 */
export const WORKBENCH_ROUTES: readonly WorkbenchRoute[] = [
  { view: "Dashboard", path: "/dashboard", label: "Dashboard", title: "Dashboard" },
  { view: "CEO", path: "/ceo", label: "CEO Control Centre", title: "CEO Control Centre" },
  { view: "Agents", path: "/agents", label: "Agents", title: "Agents" },
  { view: "Tasks", path: "/tasks", label: "Tasks", title: "Tasks" },
  { view: "Workflows", path: "/workflows", label: "Workflows", title: "Workflows" },
  { view: "Approvals", path: "/approvals", label: "Approvals", title: "Approvals" },
  { view: "Artifacts", path: "/artifacts", label: "Artifacts", title: "Artifacts" },
  { view: "Providers", path: "/providers", label: "Providers", title: "Providers" },
]

export function routeForView(view: WorkbenchView): WorkbenchRoute {
  const route = WORKBENCH_ROUTES.find((candidate) => candidate.view === view)
  if (!route) throw new Error(`Unknown workbench view: ${view}`)
  return route
}

/**
 * Resolve a pathname to a view, or null for unknown routes (which the
 * App Router renders as the 404 page). `/` and `/dashboard` are the
 * dashboard; `/tasks/<id>` belongs to Tasks. Trailing slashes are
 * tolerated; matching is otherwise exact so look-alike paths 404.
 */
export function viewForPathname(pathname: string | null | undefined): WorkbenchView | null {
  if (!pathname) return null
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname
  if (path === "/" || path === "/dashboard") return "Dashboard"
  if (/^\/tasks\/[^/]+$/.test(path)) return "Tasks"
  const route = WORKBENCH_ROUTES.find((candidate) => candidate.path === path)
  return route ? route.view : null
}

/* ------------------------------------------------------------------ */
/* Backend status: single source of truth                              */
/* ------------------------------------------------------------------ */

export type BackendStatusState = "loading" | "healthy" | "degraded" | "unavailable"

export interface BackendStatus {
  state: BackendStatusState
  label: string
  detail: string
}

export interface BackendStatusInput {
  /** True until the first load settles (not background refresh). */
  loading: boolean
  /** Public health endpoint outcome; null = not settled yet. */
  healthOk: boolean | null
  /** Protected resources that loaded successfully. */
  protectedLoaded: number
  /** Protected resources that failed (401/403/5xx/network). */
  protectedFailed: number
  /**
   * True when protected failures are guest authorization (401/403)
   * rather than backend failure. Guests must never be told the backend
   * is down, and health-ok must never be shown as data-available.
   */
  guestRestricted: boolean
}

/**
 * Derive the one backend status shown everywhere (topbar, hero, banner).
 *
 * - loading: first load has not settled — never claim ready/down yet.
 * - unavailable: health failed, or health ok but every protected
 *   resource failed for a non-guest reason.
 * - degraded: health ok but some (not all) protected data failed, or
 *   the visitor is a guest: health may pass while protected data is
 *   restricted, which is not "healthy" for this session.
 * - healthy: health ok and every protected resource loaded.
 *
 * A health-endpoint response alone is never proof protected data is
 * available: healthy requires protected resources to have loaded.
 */
export function deriveBackendStatus(input: BackendStatusInput): BackendStatus {
  if (input.loading || input.healthOk === null) {
    return { state: "loading", label: "Checking backend", detail: "Waiting for the first backend response." }
  }
  if (!input.healthOk) {
    return { state: "unavailable", label: "Backend unavailable", detail: "The backend health check failed." }
  }
  if (input.protectedFailed > 0 && input.protectedLoaded === 0) {
    if (input.guestRestricted) {
      return {
        state: "degraded",
        label: "Sign in required",
        detail: "The backend responded, but workforce data requires sign-in.",
      }
    }
    return {
      state: "unavailable",
      label: "Backend data unavailable",
      detail: "The health check passed, but no workforce data could be loaded.",
    }
  }
  if (input.protectedFailed > 0) {
    return {
      state: "degraded",
      label: "Backend degraded",
      detail: "Some workforce data could not be loaded.",
    }
  }
  return { state: "healthy", label: "Systems ready", detail: "Health check passed and workforce data loaded." }
}

/* ------------------------------------------------------------------ */
/* Honest empty / error states                                         */
/* ------------------------------------------------------------------ */

export type ResourceState = "loading" | "ready" | "guest-restricted" | "unavailable" | "failed"

export interface ResourceStateInput {
  loading: boolean
  /** HTTP status of the failed request; 0 = network/timeout; null = ok. */
  errorStatus: number | null
}

/**
 * Classify one resource so the UI can distinguish true zero (ready with
 * an empty list) from loading, guest restriction, backend unavailability
 * and other request failures. 401/403 is guest/authorization, 502/503/504
 * and network errors are backend unavailable, anything else is a failed
 * request.
 */
export function resourceState(input: ResourceStateInput): ResourceState {
  if (input.loading) return "loading"
  if (input.errorStatus === null) return "ready"
  if (input.errorStatus === 401 || input.errorStatus === 403) return "guest-restricted"
  if (input.errorStatus === 0 || input.errorStatus === 502 || input.errorStatus === 503 || input.errorStatus === 504) {
    return "unavailable"
  }
  return "failed"
}

/**
 * Display value for a metric count. A number (including a true zero) is
 * shown only when the underlying data actually loaded; loading shows an
 * ellipsis and every non-ready state shows an em dash — never zero for
 * unavailable, unauthorized or not-yet-loaded data.
 */
export function metricDisplay(state: ResourceState, value: number | null | undefined): string {
  if (state === "loading") return "…"
  if (state !== "ready" || value === null || value === undefined || Number.isNaN(value)) return "—"
  return String(value)
}

/** Heading for a list section that never claims emptiness prematurely. */
export function listHeading(state: ResourceState, count: number, noun: string): string {
  switch (state) {
    case "loading":
      return `Loading ${noun}…`
    case "guest-restricted":
      return `${capitalize(noun)} require sign-in`
    case "unavailable":
      return `${capitalize(noun)} unavailable`
    case "failed":
      return `${capitalize(noun)} could not be loaded`
    case "ready":
      return count > 0 ? `${count} ${noun}` : `No ${noun} yet`
  }
}

export interface ResourceCopyInput {
  loading: boolean
  /** HTTP status of the failed request; 0 = network/timeout; null = ok. */
  errorStatus: number | null
  /** Loaded item count; only meaningful when the request succeeded. */
  count: number
  /** Plural noun for the resource, e.g. "agents", "approvals". */
  noun: string
  /** True-empty copy, shown only for a successfully loaded empty list. */
  emptyTitle?: string
  emptyDetail?: string
  /** Badge copy for the ready state (defaults to "<count> <noun>"). */
  readyBadge?: string
}

export interface ResourceCopy {
  state: ResourceState
  /** True when retained data is shown after a failed refresh. */
  stale?: boolean
  /** Section heading (see listHeading). */
  heading: string
  /** Empty/error panel title for non-ready and true-empty states. */
  title: string
  /** Empty/error panel detail. */
  detail: string
  /** Count badge; never a number unless the data actually loaded. */
  badge: string
}

/**
 * The one copy model every resource view renders from (issue #8 review
 * P1). Views pass their retained HTTP error status through here instead
 * of a boolean, so classification cannot drift between sections:
 *
 * - guest-restricted (401/403): "Sign in to view …" — never
 *   "Unavailable" / "Unable to load", which would mislabel an
 *   authorization boundary as a backend failure.
 * - unavailable (502/503/504/network): backend-unavailable copy.
 * - failed (any other status): failed-request copy.
 * - loading: loading copy, no count.
 * - ready: a real count (including true zero) and true-empty copy only
 *   when the loaded list is actually empty.
 */
export function resourceCopy(input: ResourceCopyInput): ResourceCopy {
  // Transient refresh failure after a successful load must not blank
  // previously loaded data (owner live test 2026-12-22: 38 tasks then
  // "unavailable"). Retained rows stay visible, marked stale; the
  // page-level banner still reports the partial failure. Auth failures
  // (401/403) never show retained protected data.
  const stale =
    !input.loading &&
    input.count > 0 &&
    input.errorStatus !== null &&
    input.errorStatus !== 0 &&
    input.errorStatus !== 401 &&
    input.errorStatus !== 403
  if (stale) {
    return {
      state: "ready",
      stale: true,
      heading: `${input.count} ${input.noun}`,
      title: `${input.count} ${input.noun}`,
      detail: `Refresh failed; showing the last loaded ${input.noun}. Use Refresh to retry.`,
      badge: `${input.count} ${input.noun} (stale)`,
    }
  }
  const state = resourceState(input)
  const heading = listHeading(state, input.count, input.noun)
  switch (state) {
    case "loading":
      return { state, heading, title: `Loading ${input.noun}…`, detail: `Waiting for the backend to return ${input.noun}.`, badge: "Loading" }
    case "guest-restricted":
      return {
        state,
        heading,
        title: `Sign in to view ${input.noun}.`,
        detail: `${capitalize(input.noun)} are restricted to signed-in users. Sign in to view them.`,
        badge: "Sign in required",
      }
    case "unavailable":
      return {
        state,
        heading,
        title: `${capitalize(input.noun)} unavailable.`,
        detail: `The backend is unavailable, so ${input.noun} could not be loaded. Try again shortly.`,
        badge: "Unavailable",
      }
    case "failed":
      return {
        state,
        heading,
        title: `Unable to load ${input.noun}.`,
        detail: `The request for ${input.noun} failed. Try refreshing; if it persists, check the backend.`,
        badge: "Could not load",
      }
    case "ready":
      return {
        state,
        heading,
        title: input.count > 0 ? `${input.count} ${input.noun}` : input.emptyTitle ?? `No ${input.noun} yet.`,
        detail: input.count > 0 ? "" : input.emptyDetail ?? `No ${input.noun} have been reported yet.`,
        badge: input.readyBadge ?? `${input.count} ${input.noun}`,
      }
  }
}

export interface DashboardMetricInput {
  loading: boolean
  /** Canonical /workforce/status metric; undefined when not reported. */
  metric: number | undefined
  /** HTTP error status of the status request; null = ok. */
  statusErrorStatus: number | null
  /** Fallback count from the resource list itself, when available. */
  fallback?: number
  /** HTTP error status of the fallback resource; null = ok. */
  fallbackErrorStatus?: number | null
}

/**
 * Dashboard fallback metrics use the same classification as the views:
 * the canonical status metric wins when it loaded; otherwise the
 * fallback list count is shown only when that resource loaded (true
 * zero included). Guest/unavailable/failed on both sources renders an
 * em dash via metricDisplay — never a fabricated zero.
 */
export function dashboardMetric(input: DashboardMetricInput): string {
  const statusState = resourceState({ loading: input.loading, errorStatus: input.statusErrorStatus })
  if (statusState === "ready" && input.metric !== undefined) return metricDisplay(statusState, input.metric)
  // Retained status/fallback values survive a transient (non-auth)
  // refresh failure instead of blanking to an em dash.
  const transient = (status: number | null | undefined) =>
    status !== null && status !== undefined && status !== 401 && status !== 403
  if (!input.loading && input.metric !== undefined && transient(input.statusErrorStatus)) {
    return String(input.metric)
  }
  if (
    !input.loading &&
    input.fallback !== undefined &&
    input.fallback > 0 &&
    transient(input.fallbackErrorStatus)
  ) {
    return String(input.fallback)
  }
  if (input.fallback !== undefined) {
    const fallbackState = resourceState({
      loading: input.loading,
      errorStatus: input.fallbackErrorStatus ?? null,
    })
    if (fallbackState === "ready") return metricDisplay(fallbackState, input.fallback)
    if (fallbackState === "loading") return metricDisplay(fallbackState, input.fallback)
  }
  return metricDisplay(statusState, input.metric)
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/* ------------------------------------------------------------------ */
/* Login validation                                                    */
/* ------------------------------------------------------------------ */

export interface LoginValidation {
  emailError: string | null
  passwordError: string | null
  canSubmit: boolean
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Client-side login validation. Empty fields disable submit without
 * showing errors until the user has typed (or tried to submit);
 * malformed email is reported inline. Password rules are deliberately
 * not invented here — the server remains the authority.
 */
export function validateLogin(email: string, password: string, attempted = false): LoginValidation {
  const trimmedEmail = email.trim()
  let emailError: string | null = null
  if (!trimmedEmail) {
    if (attempted) emailError = "Enter your email address."
  } else if (!EMAIL_PATTERN.test(trimmedEmail)) {
    emailError = "Enter a valid email address."
  }
  let passwordError: string | null = null
  if (!password && attempted) passwordError = "Enter your password."
  return {
    emailError,
    passwordError,
    canSubmit: Boolean(trimmedEmail) && EMAIL_PATTERN.test(trimmedEmail) && password.length > 0,
  }
}

/**
 * Map a login failure to a safe user-facing message. Raw server detail
 * is never echoed: credential failures stay generic (no account
 * enumeration), and infrastructure detail stays server-side.
 */
export function safeLoginError(status: number | null): string {
  if (status === 401 || status === 403) return "Email or password is incorrect."
  if (status === 429) return "Too many sign-in attempts. Wait a moment and try again."
  if (status !== null && status >= 500) return "Sign-in is temporarily unavailable. Try again shortly."
  return "Unable to sign in. Check your connection and try again."
}
