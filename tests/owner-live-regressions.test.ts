import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resourceCopy, dashboardMetric, deriveBackendStatus } from "../lib/workbench-ui-state.ts"
import { forgotPasswordEligible, passwordResetRejection, PASSWORD_MIN_LENGTH } from "../lib/auth-flow.ts"
import { MutationLatch, BusyMutationOnSuccessError, dispatchBusyMutation, dispatchWithLatch, reconcileAfterRefresh } from "../lib/mutation-latch.ts"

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
  let blockedDuringSuccessRefresh = false
  let releaseRefresh!: () => void
  const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
  const pending = dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => { ceoCalls += 1; seenInsideAction.push([ui.busyId, ui.mutationBlocked]); return gate },
    isOutcomeUnknown: () => true,
    onSuccess: async () => {
      busyDuringSuccessRefresh = ui.busyId
      blockedDuringSuccessRefresh = ui.mutationBlocked
      await refreshGate
    },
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
  // Let the success refresh start; it is still gated open.
  await new Promise((resolve) => setImmediate(resolve))
  // Latch + blocked + busy are held through the success refresh
  // (gritgrid-workbench #56 Astra/GPT P2-1): a second mutation
  // dispatching mid-refresh is refused, never invokes its action,
  // and cannot have its busy marker clobbered by the first
  // operation's cleanup because it never acquired the latch.
  assert.equal(busyDuringSuccessRefresh, "ceo")
  assert.equal(blockedDuringSuccessRefresh, true)
  assert.equal(ui.busyId, "ceo")
  assert.equal(ui.mutationBlocked, true)
  assert.equal(ui.ceoSubmitDisabled(), true)
  let refreshCrossCalls = 0
  const refreshCross = await dispatchBusyMutation({
    latch, id: "task-2", ui,
    action: async () => { refreshCrossCalls += 1; return "y" },
    isOutcomeUnknown: () => true,
  })
  assert.deepEqual(refreshCross, { dispatched: false, reason: "in-flight" })
  assert.equal(refreshCrossCalls, 0)
  assert.equal(ui.busyId, "ceo")
  assert.equal(ui.mutationBlocked, true)
  releaseRefresh()
  assert.deepEqual(await pending, { dispatched: true, value: "created" })
  assert.equal(ceoCalls, 1)
  // After the refresh completes, controls re-enable and the next
  // dispatch is allowed.
  assert.equal(ui.busyId, null)
  assert.equal(ui.mutationBlocked, false)
  assert.equal(ui.ceoSubmitDisabled(), false)
  assert.deepEqual(await dispatchBusyMutation({
    latch, id: "task-2", ui,
    action: async () => { refreshCrossCalls += 1; return "y" },
    isOutcomeUnknown: () => true,
  }), { dispatched: true, value: "y" })
  assert.equal(refreshCrossCalls, 1)
  assert.equal(ui.busyId, null)
  assert.equal(ui.mutationBlocked, false)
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

// gritgrid-workbench #56 Astra/GPT P2-2: a UI-sync throw after
// latch acquisition must not wedge the latch in-flight with the
// action never invoked.
test("dispatch seam: UI setup throw settles definite-not-sent; latch recoverable", async () => {
  for (const failAt of ["setBusyId", "syncMutationBlocked"] as const) {
    const latch = new MutationLatch()
    const ui = fakeDashboardUi()
    const realSetBusyId = ui.setBusyId
    const realSync = ui.syncMutationBlocked
    let armed = true
    ui.setBusyId = (id) => {
      if (armed && failAt === "setBusyId" && id !== null) throw new Error("ui busy fault")
      realSetBusyId(id)
    }
    ui.syncMutationBlocked = (blocked) => {
      if (armed && failAt === "syncMutationBlocked" && blocked) throw new Error("ui sync fault")
      realSync(blocked)
    }
    let calls = 0
    await assert.rejects(dispatchBusyMutation({
      latch, id: "ceo", ui,
      action: async () => { calls += 1; return "sent" },
      isOutcomeUnknown: () => true,
    }), /ui (busy|sync) fault/)
    assert.equal(calls, 0, `${failAt}: action never invoked`)
    assert.equal(latch.inFlight, false, `${failAt}: latch not wedged`)
    assert.equal(latch.blocked, false, `${failAt}: definite-not-sent releases latch`)
    assert.equal(ui.busyId, null, `${failAt}: busy cleared best-effort`)
    assert.equal(ui.mutationBlocked, false)
    // Recoverable: once the UI fault clears, dispatch works.
    armed = false
    assert.deepEqual(await dispatchBusyMutation({
      latch, id: "ceo", ui,
      action: async () => { calls += 1; return "sent" },
      isOutcomeUnknown: () => true,
    }), { dispatched: true, value: "sent" })
    assert.equal(calls, 1)
  }
})

// gritgrid-workbench #56 GPT/Astra P2-3: a throwing outcome
// classifier fails closed as outcome-unknown, never wedged
// in-flight and never released as definite.
test("dispatch seam: classifier throw settles outcome-unknown until reconcile", async () => {
  const latch = new MutationLatch()
  const ui = fakeDashboardUi()
  let calls = 0
  await assert.rejects(dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => { calls += 1; throw new Error("response lost") },
    isOutcomeUnknown: () => { throw new Error("classifier fault") },
  }), /response lost/) // original action error propagates, not the classifier's
  assert.equal(latch.inFlight, false)
  assert.equal(latch.outcomeUnknown, true)
  assert.equal(ui.busyId, null)
  assert.equal(ui.mutationBlocked, true)
  const retry = await dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => { calls += 1; return "dup" },
    isOutcomeUnknown: () => false,
  })
  assert.deepEqual(retry, { dispatched: false, reason: "outcome-unknown" })
  assert.equal(calls, 1)
  // Failed refresh keeps it blocked; authoritative success clears.
  assert.equal(await reconcileAfterRefresh(latch, async () => false), false)
  assert.equal(latch.blocked, true)
  assert.equal(await reconcileAfterRefresh(latch, async () => true), true)
  assert.equal(latch.blocked, false)
  // Same fail-closed classifier rule in the plain latch seam.
  const plain = new MutationLatch()
  await assert.rejects(dispatchWithLatch(
    plain,
    async () => { throw new Error("lost") },
    () => { throw new Error("classifier fault") },
  ), /lost/)
  assert.equal(plain.inFlight, false)
  assert.equal(plain.outcomeUnknown, true)
})

// gritgrid-workbench #56 P3s: cleanup/refusal UI-sync throws never
// mask the dispatch outcome; an onSuccess throw is distinguishable
// from an action failure and settles definite.
test("dispatch seam: cleanup UI throw does not mask success; onSuccess throw is distinct", async () => {
  const latch = new MutationLatch()
  const ui = fakeDashboardUi()
  const realSetBusyId = ui.setBusyId
  const realSync = ui.syncMutationBlocked
  ui.setBusyId = (id) => {
    if (id === null) throw new Error("cleanup busy fault")
    realSetBusyId(id)
  }
  ui.syncMutationBlocked = (blocked) => {
    if (!blocked) throw new Error("cleanup sync fault")
    realSync(blocked)
  }
  // Definite success still reports success despite cleanup faults.
  assert.deepEqual(await dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => "created",
    isOutcomeUnknown: () => true,
  }), { dispatched: true, value: "created" })
  assert.equal(latch.blocked, false)
  ui.setBusyId = realSetBusyId
  ui.syncMutationBlocked = realSync

  // Refused dispatch: a throwing blocked re-sync does not escape;
  // the refusal (and the in-flight busy marker) stand.
  let release!: (value: string) => void
  const gate = new Promise<string>((resolve) => { release = resolve })
  const pending = dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => gate,
    isOutcomeUnknown: () => true,
  })
  ui.syncMutationBlocked = () => { throw new Error("refusal sync fault") }
  let crossCalls = 0
  assert.deepEqual(await dispatchBusyMutation({
    latch, id: "task-1", ui,
    action: async () => { crossCalls += 1; return "x" },
    isOutcomeUnknown: () => true,
  }), { dispatched: false, reason: "in-flight" })
  assert.equal(crossCalls, 0)
  assert.equal(ui.busyId, "ceo")
  ui.syncMutationBlocked = realSync
  release("done")
  assert.deepEqual(await pending, { dispatched: true, value: "done" })

  // onSuccess throw: mutation succeeded, latch settles definite,
  // error is the distinct wrapper carrying the value.
  await assert.rejects(dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => "created-2",
    isOutcomeUnknown: () => true,
    onSuccess: async () => { throw new Error("refresh fault") },
  }), (error: unknown) => {
    assert.ok(error instanceof BusyMutationOnSuccessError)
    assert.equal(error.value, "created-2")
    assert.match(String(error.handlerError), /refresh fault/)
    return true
  })
  assert.equal(latch.blocked, false)
  assert.equal(ui.busyId, null)
  assert.equal(ui.mutationBlocked, false)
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
