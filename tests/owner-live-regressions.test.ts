import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resourceCopy, dashboardMetric, deriveBackendStatus } from "../lib/workbench-ui-state.ts"
import { forgotPasswordEligible, passwordResetRejection, PASSWORD_MIN_LENGTH } from "../lib/auth-flow.ts"

// Owner live test 2026-12-22: 38 tasks loaded, refresh failed, retry loaded.
test("tasks: 38-row success -> failed refresh preserves -> retry clears stale", () => {
  const ok = resourceCopy({ loading: false, errorStatus: null, count: 38, noun: "tasks" })
  assert.equal(ok.state, "ready"); assert.notEqual(ok.stale, true)
  const stale = resourceCopy({ loading: false, errorStatus: 504, count: 38, noun: "tasks" })
  assert.equal(stale.state, "ready"); assert.equal(stale.stale, true)
  assert.match(stale.detail, /last loaded tasks/)
  assert.equal(dashboardMetric({ loading: false, metric: 38, statusErrorStatus: 504 }), "38")
  const retry = resourceCopy({ loading: false, errorStatus: null, count: 38, noun: "tasks" })
  assert.notEqual(retry.stale, true)
  // Loading with no data is never a false empty; failed with no data is unavailable.
  assert.equal(resourceCopy({ loading: true, errorStatus: null, count: 0, noun: "tasks" }).state, "loading")
  assert.equal(resourceCopy({ loading: false, errorStatus: 500, count: 0, noun: "tasks" }).state, "failed")
})

test("dashboard: partial panel failure is degraded, never healthy or zero-masked", () => {
  const s = deriveBackendStatus({ loading: false, healthOk: true, protectedLoaded: 2, protectedFailed: 1, guestRestricted: false })
  assert.notEqual(s.state, "healthy")
  assert.equal(dashboardMetric({ loading: false, metric: undefined, statusErrorStatus: 504 }), "—")
  assert.equal(dashboardMetric({ loading: false, metric: 0, statusErrorStatus: 0 }), "0")
})

test("forgot password: only Active non-forced-change accounts eligible", () => {
  assert.equal(forgotPasswordEligible({ status: "Active", mustChangePassword: false }), true)
  assert.equal(forgotPasswordEligible({ status: "Active", mustChangePassword: true }), false)
  assert.equal(forgotPasswordEligible({ status: "Pending", mustChangePassword: false }), false)
  assert.equal(forgotPasswordEligible(null), false)
  const now = Date.now()
  const forgot = { used: false, mustChangePassword: false, status: "Active", purpose: "FORGOT_PASSWORD", expectedPurpose: "FORGOT_PASSWORD" as const }
  assert.match(passwordResetRejection({ ...forgot, expiresAtMs: now - 1 }, now)!, /expired/)
  assert.match(passwordResetRejection({ ...forgot, expiresAtMs: now + 1000, used: true }, now)!, /already used/)
  // Cross-purpose + post-issuance state change (GPT R1, PR #12).
  assert.match(passwordResetRejection({ ...forgot, expiresAtMs: now + 1000, expectedPurpose: "FORCED_FIRST_LOGIN" }, now)!, /not valid for this flow/)
  assert.match(passwordResetRejection({ ...forgot, expiresAtMs: now + 1000, mustChangePassword: true }, now)!, /not available/)
})

test("CEO submit: busy always cleared in finally; button disabled while busy (no duplicates)", () => {
  const src = readFileSync(new URL("../components/workbench/workforce-dashboard.tsx", import.meta.url), "utf8")
  assert.match(src, /setBusyId\("ceo"\)[\s\S]{0,1200}finally \{ setBusyId\(null\) \}/)
  assert.match(src, /disabled=\{busy \|\| !goal\.trim\(\)/)
  const client = readFileSync(new URL("../lib/ai/client.ts", import.meta.url), "utf8")
  assert.match(client, /BackendTimeoutError/)
  assert.match(client, /AbortController/)
})

test("password policy copy matches owner minimum (10) on login/reset", () => {
  assert.equal(PASSWORD_MIN_LENGTH, 10)
  for (const page of ["../app/login/page.tsx", "../app/reset-password/page.tsx"]) {
    const src = readFileSync(new URL(page, import.meta.url), "utf8")
    assert.match(src, /At least 10 characters/)
    assert.doesNotMatch(src, /At least 12 characters/)
    assert.match(src, /minLength=\{10\}/)
  }
})
