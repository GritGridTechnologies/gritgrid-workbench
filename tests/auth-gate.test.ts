import assert from "node:assert/strict"
import test from "node:test"
import {
  authGateDecision,
  isPublicAuthPath,
  loginRedirectPath,
  PUBLIC_AUTH_PATHS,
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
