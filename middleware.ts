import { NextResponse, type NextRequest } from "next/server"
import {
  authGateDecision,
  isPublicAuthPath,
  isTrustedRequestOrigin,
  sessionCookieHeader,
  SESSION_VERIFY_TIMEOUT_MS,
} from "@/lib/auth-gate"

/**
 * Login-first gate for dashboard pages (owner directive, Issue #34).
 *
 * Signed-out requests to any protected page are redirected to /login
 * before the dashboard shell renders — entry is never the dashboard.
 * A presented gg_session cookie is not trusted by presence: it is
 * verified server-side against GET /api/auth/session (hashed-token DB
 * lookup, Active account, expiry, must-change-password excluded), and
 * any failure — invalid, expired, or auth service unreachable — fails
 * closed to /login. Public account-entry pages (/login, /signup,
 * /forgot-password, /reset-password, /approve) stay reachable; they
 * grant no session by themselves.
 *
 * API routes are excluded here because each enforces its own session /
 * role check server-side (requireSession / requireRole); this gate is
 * the page-entry redirect, not a substitute for those checks.
 */

// Keep in sync with SESSION_COOKIE in lib/auth-server.ts. Importing that
// module here would pull the Neon/bcrypt server stack into middleware.
const SESSION_COOKIE = "gg_session"

async function sessionIsValid(
  request: NextRequest,
  sessionCookieValue: string,
): Promise<boolean> {
  // Never send the session cookie to an origin other than the
  // configured Workbench origin (spoofed-Host defence); fail closed.
  if (
    !isTrustedRequestOrigin(
      request.nextUrl.origin,
      process.env.WORKBENCH_BASE_URL,
    )
  ) {
    return false
  }
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(),
    SESSION_VERIFY_TIMEOUT_MS,
  )
  try {
    const response = await fetch(new URL("/api/auth/session", request.url), {
      // Forward only the session cookie, never the whole Cookie header.
      headers: { cookie: sessionCookieHeader(sessionCookieValue) },
      cache: "no-store",
      signal: controller.signal,
    })
    if (!response.ok) return false
    const payload = (await response.json().catch(() => null)) as
      | { user?: unknown }
      | null
    return (
      typeof payload?.user === "object" && payload.user !== null
    )
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

export async function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl
  if (isPublicAuthPath(pathname)) return NextResponse.next()

  const sessionCookieValue = request.cookies.get(SESSION_COOKIE)?.value
  const hasSessionCookie = Boolean(sessionCookieValue)
  const sessionValid =
    hasSessionCookie && sessionCookieValue
      ? await sessionIsValid(request, sessionCookieValue)
      : null
  const decision = authGateDecision({
    pathname,
    search,
    hasSessionCookie,
    sessionValid,
  })
  if (decision.action === "allow") return NextResponse.next()
  return NextResponse.redirect(new URL(decision.location, request.url))
}

export const config = {
  // Pages only: exclude API routes at a path boundary (own auth
  // checks), Next internals, the favicon, and known static-file
  // extensions. Dotted dynamic segments (e.g. /tasks/a.b) and page
  // prefixes such as /apiary still run the gate. Keep this literal
  // in sync with AUTH_GATE_MATCHER in lib/auth-gate.ts (pinned by
  // tests/auth-gate.test.ts); Next.js requires a static literal here.
  matcher: [
    "/((?!api(?:/|$)|_next/static(?:/|$)|_next/image(?:/|$)|favicon\\.ico$|favicon\\.svg$|.*\\.(?:png|jpe?g|gif|svg|webp|avif|ico|css|js|mjs|map|txt|xml|json|woff2?|ttf|otf|eot|pdf)$).*)",
  ],
}
