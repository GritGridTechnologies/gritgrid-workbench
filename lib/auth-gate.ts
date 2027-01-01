import { parseWorkbenchBaseUrl } from "./base-url.ts"

/**
 * Pure login-first gate decisions (unit-testable, no secrets, no I/O).
 *
 * The Workbench entry point is login-first: every dashboard page requires
 * a real server-side session (Neon-backed, see lib/auth-server.ts).
 * Middleware (middleware.ts) applies these decisions before a protected
 * page renders, so a signed-out visitor never receives the dashboard
 * shell. Only the account-entry pages below are reachable signed out;
 * they issue no session by themselves (sign-up stays pending owner
 * approval, reset/approval tokens are single-use and purpose-bound).
 *
 * This module decides *whether* to redirect; whether a presented session
 * cookie is genuine is decided server-side by GET /api/auth/session
 * (hashed-token lookup, Active account, expiry), never by cookie
 * presence alone. Protected APIs keep their own requireSession checks.
 */

/** Pages reachable without a session. Exact paths only. */
export const PUBLIC_AUTH_PATHS: readonly string[] = [
  "/login",
  "/signup",
  "/forgot-password",
  "/reset-password",
  "/approve",
]

function normalizePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) return pathname.slice(0, -1)
  return pathname
}

export function isPublicAuthPath(pathname: string): boolean {
  return PUBLIC_AUTH_PATHS.includes(normalizePathname(pathname))
}

/**
 * Login URL carrying the originally requested internal path as `next`.
 * `next` is built only from the request pathname+search (never from a
 * caller-supplied absolute URL), and the login page additionally runs it
 * through safeNextPath before navigating.
 */
export function loginRedirectPath(pathname: string, search: string = ""): string {
  const next = `${normalizePathname(pathname)}${search}`
  if (next === "/" || next === "") return "/login?next=%2Fdashboard"
  return `/login?next=${encodeURIComponent(next)}`
}

export type AuthGateInput = {
  pathname: string
  search?: string
  /** A gg_session cookie was presented (presence only, not proof). */
  hasSessionCookie: boolean
  /**
   * Result of the server-side session check: true only when
   * /api/auth/session returned a user for the presented cookie.
   * Null when no check was run (no cookie, or public page).
   */
  sessionValid: boolean | null
}

export type AuthGateDecision =
  | { action: "allow" }
  | { action: "redirect-login"; location: string }

/**
 * Fail closed: a protected page is allowed only with a session the
 * server verified. No cookie, an unverified/invalid/expired session, or
 * a failed session check all redirect to login.
 */
export function authGateDecision(input: AuthGateInput): AuthGateDecision {
  if (isPublicAuthPath(input.pathname)) return { action: "allow" }
  if (input.hasSessionCookie && input.sessionValid === true) return { action: "allow" }
  return {
    action: "redirect-login",
    location: loginRedirectPath(input.pathname, input.search ?? ""),
  }
}

/**
 * Middleware matcher (Next.js requires a static literal in
 * middleware.ts; this copy exists so tests can pin the exact pattern
 * and prove the two stay in sync).
 *
 * Pages only: API routes are excluded at a path boundary (`/api/...`
 * or exactly `/api`, never a page prefix such as `/apiary`), as are
 * Next internals, the favicon, and root-level static assets only
 * (single segment, e.g. `/logo.png`). Nested or data-looking paths
 * (`/tasks/a.png`, `/dashboard.json`, `/tasks/report.pdf`) are NOT
 * excluded: txt/xml/json/pdf are never static exclusions, so a
 * protected page cannot skip the gate by suffix.
 * A dotted dynamic segment such as `/tasks/a.b` is NOT excluded —
 * an earlier `.*\..*` exclusion let any dotted path skip the gate
 * and render the dashboard shell signed out.
 */
export const AUTH_GATE_MATCHER =
  "/((?!api(?:/|$)|_next/static(?:/|$)|_next/image(?:/|$)|favicon\\.ico$|favicon\\.svg$|[^/]+\\.(?:png|jpe?g|gif|svg|webp|avif|ico|css|js|mjs|map|woff2?|ttf|otf|eot)$).*)"

/** Whether the middleware matcher runs for a pathname (test helper). */
export function authGateMatcherMatches(pathname: string): boolean {
  return new RegExp(`^${AUTH_GATE_MATCHER}$`).test(pathname)
}

/** Session-verification self-fetch must never hang a protected page. */
export const SESSION_VERIFY_TIMEOUT_MS = 3000

/**
 * Cookie header for the session-verification self-fetch: only the
 * session cookie is forwarded, never the visitor's whole Cookie
 * header, so no unrelated cookie can reach a spoofed host.
 */
export function sessionCookieHeader(sessionCookieValue: string): string {
  return `gg_session=${encodeURIComponent(sessionCookieValue)}`
}

/**
 * Whether the request origin may receive the session cookie in the
 * verification self-fetch. When WORKBENCH_BASE_URL is configured
 * (production), the request origin must equal its origin exactly;
 * a mismatch (spoofed Host) or an unparseable configured value
 * fails closed and no cookie is sent. When it is unset outside
 * production (local/preview), the request origin is used as-is;
 * in production a missing/empty value fails closed — arbitrary
 * Origin/Host is never trusted with the session cookie.
 */
export function isTrustedRequestOrigin(
  requestOrigin: string,
  configuredBaseUrl: string | undefined,
  nodeEnv?: string,
): boolean {
  if (!configuredBaseUrl?.trim()) return nodeEnv !== "production"
  // Same shared validator as emailed token links: an invalid
  // configured value (userinfo/http/path/garbage) fails closed.
  const origin = parseWorkbenchBaseUrl(configuredBaseUrl, nodeEnv)
  return origin !== null && origin === requestOrigin
}

export type SessionVerifyFetch = (
  url: string,
  init: {
    headers: { cookie: string }
    cache: "no-store"
    redirect: "error"
    signal: AbortSignal
  },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>

/**
 * Verify a presented session cookie against GET /api/auth/session.
 * Fail closed on every path: untrusted origin (cookie never sent),
 * non-OK response, malformed payload, non-object user, network
 * error, or timeout abort. Fetch is injected so middleware
 * behaviour is unit-testable without a Next.js server.
 */
export async function verifySessionCookie(input: {
  requestOrigin: string
  configuredBaseUrl: string | undefined
  nodeEnv?: string
  sessionCookieValue: string
  fetchFn: SessionVerifyFetch
  timeoutMs?: number
}): Promise<boolean> {
  if (!isTrustedRequestOrigin(input.requestOrigin, input.configuredBaseUrl, input.nodeEnv)) {
    return false
  }
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(),
    input.timeoutMs ?? SESSION_VERIFY_TIMEOUT_MS,
  )
  try {
    const response = await input.fetchFn(
      `${input.requestOrigin}/api/auth/session`,
      {
        headers: { cookie: sessionCookieHeader(input.sessionCookieValue) },
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
      },
    )
    // Only an exact 200 is a verified session: redirects are errors
    // (redirect: "error" above) and any other status fails closed.
    if (!response.ok || response.status !== 200) return false
    const payload = (await response.json().catch(() => null)) as
      | { user?: unknown }
      | null
    const user = payload?.user
    if (typeof user !== "object" || user === null || Array.isArray(user)) return false
    const id = (user as { id?: unknown }).id
    return typeof id === "string" && id.trim().length > 0
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}
