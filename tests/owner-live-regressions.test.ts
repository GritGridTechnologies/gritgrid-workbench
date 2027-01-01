import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resourceCopy, dashboardMetric, deriveBackendStatus } from "../lib/workbench-ui-state.ts"
import { forgotPasswordEligible, passwordResetRejection, PASSWORD_MIN_LENGTH } from "../lib/auth-flow.ts"
import { MutationLatch, dispatchBusyMutation, reconcileAfterRefresh } from "../lib/mutation-latch.ts"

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

// Behavioural replacement for the former CEO busy-state source-shape
// assertion (gritgrid-workbench #55 GPT CHANGES REQUIRED): drives
// dispatchBusyMutation, the exact seam workforce-dashboard's CEO /
// task / approval / resume controls dispatch through, with a fake UI
// state sink. No source regex: busy/blocked transitions and dispatch
// counts are asserted as behaviour.
function fakeDashboardUi() {
  const ui = {
    busyId: null as string | number | null,
    mutationBlocked: false,
    setBusyId(id: string | number | null) { ui.busyId = id },
    syncMutationBlocked(blocked: boolean) { ui.mutationBlocked = blocked },
    // Dashboard passes busy={busyId === "ceo" || mutationBlocked} to
    // the CEO form, whose submit button is disabled while busy.
    ceoSubmitDisabled() { return ui.busyId === "ceo" || ui.mutationBlocked },
  }
  return ui
}

test("CEO submit: blocked syncs immediately on dispatch; cross-control refused in flight; busy clears on definite success", async () => {
  const latch = new MutationLatch()
  const ui = fakeDashboardUi()
  let release!: (value: string) => void
  const gate = new Promise<string>((resolve) => { release = resolve })
  let ceoCalls = 0
  const seenInsideAction: Array<[string | number | null, boolean]> = []
  let busyDuringSuccessRefresh: string | number | null = "unset"
  let blockedDuringSuccessRefresh = true
  const pending = dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => { ceoCalls += 1; seenInsideAction.push([ui.busyId, ui.mutationBlocked]); return gate },
    isOutcomeUnknown: () => true,
    onSuccess: async () => { busyDuringSuccessRefresh = ui.busyId; blockedDuringSuccessRefresh = ui.mutationBlocked },
  })
  // Synchronously on dispatch, before the action settles: busy set,
  // mutation-blocked already synced, CEO submit disabled.
  assert.equal(ui.busyId, "ceo")
  assert.equal(ui.mutationBlocked, true)
  assert.equal(ui.ceoSubmitDisabled(), true)
  assert.deepEqual(seenInsideAction, [["ceo", true]])
  // Cross-control dispatch while in flight: refused, its action never
  // runs, and the refusal does not clear the CEO busy marker.
  let crossCalls = 0
  const cross = await dispatchBusyMutation({
    latch, id: "task-1", ui,
    action: async () => { crossCalls += 1; return "x" },
    isOutcomeUnknown: () => true,
  })
  assert.deepEqual(cross, { dispatched: false, reason: "in-flight" })
  assert.equal(crossCalls, 0)
  assert.equal(ui.busyId, "ceo")
  assert.equal(ui.mutationBlocked, true)
  release("created")
  assert.deepEqual(await pending, { dispatched: true, value: "created" })
  assert.equal(ceoCalls, 1)
  // Busy held through the success refresh, blocked already released
  // on the definite settle; both clear afterwards.
  assert.equal(busyDuringSuccessRefresh, "ceo")
  assert.equal(blockedDuringSuccessRefresh, false)
  assert.equal(ui.busyId, null)
  assert.equal(ui.mutationBlocked, false)
  assert.equal(ui.ceoSubmitDisabled(), false)
})

test("CEO submit: ambiguous outcome clears busy but stays blocked until authoritative reconcile", async () => {
  const latch = new MutationLatch()
  const ui = fakeDashboardUi()
  let calls = 0
  await assert.rejects(dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => { calls += 1; throw new Error("response lost") },
    isOutcomeUnknown: () => true,
  }), /response lost/)
  assert.equal(ui.busyId, null) // busy always cleared
  assert.equal(ui.mutationBlocked, true) // latch/UI still synchronised blocked
  assert.equal(ui.ceoSubmitDisabled(), true)
  // No blind resubmit: refused without invoking the action.
  const retry = await dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => { calls += 1; return "dup" },
    isOutcomeUnknown: () => true,
  })
  assert.deepEqual(retry, { dispatched: false, reason: "outcome-unknown" })
  assert.equal(calls, 1)
  assert.equal(ui.busyId, null)
  // Failed/partial refresh keeps it blocked (dashboard Refresh handler
  // re-syncs blocked from the latch after reconcileAfterRefresh).
  assert.equal(await reconcileAfterRefresh(latch, async () => false), false)
  ui.syncMutationBlocked(latch.blocked)
  assert.equal(ui.mutationBlocked, true)
  // Authoritative all-reads success clears it; dispatch resumes.
  assert.equal(await reconcileAfterRefresh(latch, async () => true), true)
  ui.syncMutationBlocked(latch.blocked)
  assert.equal(ui.mutationBlocked, false)
  assert.deepEqual(await dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => { calls += 1; return "ok" },
    isOutcomeUnknown: () => true,
  }), { dispatched: true, value: "ok" })
  assert.equal(ui.busyId, null)
  assert.equal(ui.mutationBlocked, false)
})

test("CEO submit: definite failure clears busy and blocked; next dispatch allowed", async () => {
  const latch = new MutationLatch()
  const ui = fakeDashboardUi()
  await assert.rejects(dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => { throw new Error("validation") },
    isOutcomeUnknown: () => false,
  }), /validation/)
  assert.equal(ui.busyId, null)
  assert.equal(ui.mutationBlocked, false)
  assert.equal(ui.ceoSubmitDisabled(), false)
  assert.deepEqual(await dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => "ok",
    isOutcomeUnknown: () => false,
  }), { dispatched: true, value: "ok" })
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
