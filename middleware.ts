import { NextResponse, type NextRequest } from "next/server"
import { authGateDecision, isPublicAuthPath } from "@/lib/auth-gate"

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

async function sessionIsValid(request: NextRequest): Promise<boolean> {
  try {
    const response = await fetch(new URL("/api/auth/session", request.url), {
      headers: { cookie: request.headers.get("cookie") ?? "" },
      cache: "no-store",
    })
    if (!response.ok) return false
    const payload = (await response.json().catch(() => null)) as
      | { user?: unknown }
      | null
    return Boolean(payload?.user)
  } catch {
    return false
  }
}

export async function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl
  if (isPublicAuthPath(pathname)) return NextResponse.next()

  const hasSessionCookie = Boolean(request.cookies.get(SESSION_COOKIE)?.value)
  const sessionValid = hasSessionCookie ? await sessionIsValid(request) : null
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
  // Pages only: exclude API routes (own auth checks), Next internals,
  // and static files with an extension.
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico|favicon.svg|.*\\..*).*)"],
}
