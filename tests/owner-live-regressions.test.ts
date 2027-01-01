import test, { mock } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resourceCopy, dashboardMetric, deriveBackendStatus } from "../lib/workbench-ui-state.ts"
import { forgotPasswordEligible, passwordResetRejection, PASSWORD_MIN_LENGTH } from "../lib/auth-flow.ts"
import { MutationLatch, BusyMutationOnSuccessError, BusyMutationOnSuccessTimeoutError, MutationDispatchSetupError, MutationResolvedOutcomeUnknownError, MutationActionTimeoutError, DEFAULT_RECONCILE_TIMEOUT_MS, pendingMutationPrincipalId, dispatchBusyMutation as dispatchBusyMutationRaw, dispatchWithLatch as dispatchWithLatchRaw, mutationLatchSnapshot, pendingMutationIntent, reconcileAfterRefresh as reconcileAfterRefreshRaw, reconcileAfterRefreshDetailed as reconcileAfterRefreshDetailedRaw, reconcileWithEvidenceDetailed as reconcileWithEvidenceDetailedRaw, sharedMutationLatch, subscribeMutationLatch } from "../lib/mutation-latch.ts"
// F1: principalId is required at dispatch; existing cases run as one
// test principal unless they specify another. Raw seams used below
// for the absent-principal rejection cases.
const TEST_PRINCIPAL = "USR-test-principal"
const dispatchBusyMutation = (options: any) =>
  dispatchBusyMutationRaw({ principalId: TEST_PRINCIPAL, ...options,
    ...(options?.principalId === undefined ? { principalId: TEST_PRINCIPAL } : {}) })
const dispatchWithLatch = (latch: any, action: any, classifier: any, options?: any) =>
  dispatchWithLatchRaw(latch, action, classifier,
    { principalId: TEST_PRINCIPAL, ...options,
      ...(options?.principalId === undefined ? { principalId: TEST_PRINCIPAL } : {}) })
const withPrincipal = (options?: any) => {
  if (!options) return { principalId: TEST_PRINCIPAL }
  // Proxy, not spread: option getters must run inside the seam.
  return new Proxy(options, {
    get: (target, prop, receiver) =>
      prop === "principalId" && target.principalId === undefined
        ? TEST_PRINCIPAL : Reflect.get(target, prop, receiver),
  })
}
const reconcileAfterRefresh = (latch: any, refresh: any, options?: any) =>
  reconcileAfterRefreshRaw(latch, refresh, withPrincipal(options))
const reconcileAfterRefreshDetailed = (latch: any, refresh: any, options?: any) =>
  reconcileAfterRefreshDetailedRaw(latch, refresh, withPrincipal(options))
const reconcileWithEvidenceDetailed = (latch: any, intent: any, refresh: any, options?: any) =>
  reconcileWithEvidenceDetailedRaw(latch, intent, refresh, withPrincipal(options))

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
    }), (error: unknown) => {
      assert.ok(error instanceof MutationDispatchSetupError, String(error))
      assert.equal(error.dispatched, false)
      assert.match(String(error.cause), /ui (busy|sync) fault/)
      return true
    })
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

// gritgrid-workbench #57 GPT/Astra P2: settle/reconcile were public
// unowned operations. Tokenless/foreign transitions from inside
// action, onSuccess, classifier and UI callbacks must not release a
// live dispatch, admit an inner dispatch, clobber its busy marker,
// or erase a post-forward unknown outcome.
test("dispatch seam: tokenless settle/reconcile reentrancy cannot release or erase", async () => {
  const latch = new MutationLatch()
  const ui = fakeDashboardUi()
  const foreign = latch as unknown as { reconcile?: () => void }
  let innerCalls = 0
  const inner = () => dispatchBusyMutation({
    latch, id: "inner", ui,
    action: async () => { innerCalls += 1; return "inner" },
    isOutcomeUnknown: () => true,
  })
  const result = await dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => {
      assert.equal(latch.settleDefinite(), false)
      assert.equal(latch.settleOutcomeUnknown(), false)
      foreign.reconcile?.()
      assert.deepEqual(await inner(), { dispatched: false, reason: "in-flight" })
      assert.equal(ui.busyId, "ceo")
      return "created"
    },
    isOutcomeUnknown: () => true,
    onSuccess: async () => {
      assert.equal(latch.settleDefinite(), false)
      foreign.reconcile?.()
      assert.deepEqual(await inner(), { dispatched: false, reason: "in-flight" })
      assert.equal(ui.busyId, "ceo")
      assert.equal(ui.mutationBlocked, true)
    },
  })
  assert.deepEqual(result, { dispatched: true, value: "created" })
  assert.equal(innerCalls, 0)
  assert.equal(ui.busyId, null)
  assert.equal(ui.mutationBlocked, false)

  // Classifier + finally-callback reentrancy after a post-forward
  // ambiguous failure: the unknown hold must survive both.
  const latch2 = new MutationLatch()
  const ui2 = fakeDashboardUi()
  const realSetBusyId = ui2.setBusyId
  let finallyReconcile: Promise<unknown> | null = null
  let refreshRan = 0
  ui2.setBusyId = (id) => {
    if (id === null) {
      assert.equal(latch2.settleDefinite(), false)
      foreign.reconcile?.()
      finallyReconcile = reconcileAfterRefreshDetailed(latch2, async () => {
        refreshRan += 1
        return true
      })
    }
    realSetBusyId(id)
  }
  await assert.rejects(dispatchBusyMutation({
    latch: latch2, id: "ceo", ui: ui2,
    action: async () => { throw new Error("response lost") },
    isOutcomeUnknown: () => {
      assert.equal(latch2.settleDefinite(), false)
      return true
    },
  }), /response lost/)
  assert.equal(latch2.outcomeUnknown, true)
  assert.equal(ui2.mutationBlocked, true)
  assert.deepEqual(await finallyReconcile, {
    reconciled: false, reason: "dispatch-active", refreshRan: false,
  })
  assert.equal(refreshRan, 0)
  assert.equal(latch2.outcomeUnknown, true)
  let redispatchCalls = 0
  assert.deepEqual(await dispatchBusyMutation({
    latch: latch2, id: "ceo", ui: ui2,
    action: async () => { redispatchCalls += 1; return "dup" },
    isOutcomeUnknown: () => false,
  }), { dispatched: false, reason: "outcome-unknown" })
  assert.equal(redispatchCalls, 0)

  // UI setup callback settling tokenlessly does not desync the seam.
  const latch3 = new MutationLatch()
  const ui3 = fakeDashboardUi()
  const realSync3 = ui3.syncMutationBlocked
  ui3.syncMutationBlocked = (blocked) => {
    if (blocked) assert.equal(latch3.settleDefinite(), false)
    realSync3(blocked)
  }
  assert.deepEqual(await dispatchBusyMutation({
    latch: latch3, id: "ceo", ui: ui3,
    action: async () => "ok",
    isOutcomeUnknown: () => true,
  }), { dispatched: true, value: "ok" })
  assert.equal(latch3.blocked, false)
})

// gritgrid-workbench #57 GPT/Astra P2: reconcile evidence must be
// exactly true and bound to the generation captured at refresh
// start; stale refreshes never clear or vouch for newer unknowns,
// and reconcile during in-flight is a typed refresh-not-run.
test("reconcile: strict true, generation-bound, typed not-run", async () => {
  for (const evidence of ["false", 1, new Boolean(false), "true", {}]) {
    const latch = new MutationLatch()
    const token = latch.acquire(TEST_PRINCIPAL); assert.ok(token)
    latch.settleOutcomeUnknown(token)
    assert.equal(
      await reconcileAfterRefresh(latch, async () => evidence as boolean),
      false, `evidence ${String(evidence)} must not clear`,
    )
    assert.equal(latch.outcomeUnknown, true)
  }
  // Idle branch: truthy non-true is not returned verbatim.
  const idle = new MutationLatch()
  assert.equal(await reconcileAfterRefresh(idle, async () => "false" as unknown as boolean), false)
  assert.equal(await reconcileAfterRefresh(idle, async () => true), true)

  // N1 (#59 successor): reconcile holds seam depth across its
  // refresh, so while a gated refresh is in progress a concurrent
  // reconcile is refused typed not-run and a dispatch cannot
  // settle a newer unknown underneath it. The gated refresh then
  // reconciles its own epoch; no stale vouch is possible.
  const latch = new MutationLatch()
  const first = latch.acquire(TEST_PRINCIPAL); assert.ok(first)
  latch.settleOutcomeUnknown(first)
  let releaseStale!: (value: boolean) => void
  const staleGate = new Promise<boolean>((resolve) => { releaseStale = resolve })
  const stale = reconcileAfterRefreshDetailed(latch, () => staleGate)
  assert.deepEqual(await reconcileAfterRefreshDetailed(latch, async () => true), {
    reconciled: false, reason: "dispatch-active", refreshRan: false,
  })
  let dispatchCalls = 0
  assert.deepEqual(await dispatchWithLatch(
    latch,
    async () => { dispatchCalls += 1; throw new Error("lost again") },
    () => true,
  ), { dispatched: false, reason: "outcome-unknown" })
  assert.equal(dispatchCalls, 0)
  assert.equal(latch.outcomeUnknown, true)
  releaseStale(true)
  assert.deepEqual(await stale, {
    reconciled: true, reason: "reconciled", refreshRan: true,
  })
  assert.equal(latch.blocked, false)

  // Idle-branch refresh: dispatch during it is refused
  // dispatch-active (seam held), so no unknown can settle under
  // the refresh and its already-clear vouch is generation-exact.
  const latch2 = new MutationLatch()
  let releaseIdle!: (value: boolean) => void
  const idleGate = new Promise<boolean>((resolve) => { releaseIdle = resolve })
  const idleRefresh = reconcileAfterRefresh(latch2, () => idleGate)
  let idleDispatchCalls = 0
  assert.deepEqual(await dispatchWithLatch(
    latch2,
    async () => { idleDispatchCalls += 1; throw new Error("lost during idle refresh") },
    () => true,
  ), { dispatched: false, reason: "dispatch-active" })
  assert.equal(idleDispatchCalls, 0)
  releaseIdle(true)
  assert.equal(await idleRefresh, true)
  assert.equal(latch2.blocked, false)

  // In-flight: typed not-run, operator refresh never invoked.
  const latch3 = new MutationLatch()
  const held = latch3.acquire(TEST_PRINCIPAL); assert.ok(held)
  let refreshCalls = 0
  assert.deepEqual(await reconcileAfterRefreshDetailed(latch3, async () => {
    refreshCalls += 1
    return true
  }), { reconciled: false, reason: "in-flight", refreshRan: false })
  assert.equal(refreshCalls, 0)
  assert.equal(latch3.inFlight, true)
  latch3.settleDefinite(held)

  // Hung reconcile refresh with a deadline: typed timeout, latch
  // held, late true clears nothing.
  const latch4 = new MutationLatch()
  const token4 = latch4.acquire(TEST_PRINCIPAL); assert.ok(token4)
  latch4.settleOutcomeUnknown(token4)
  let releaseHung!: (value: boolean) => void
  const hungGate = new Promise<boolean>((resolve) => { releaseHung = resolve })
  assert.deepEqual(
    await reconcileAfterRefreshDetailed(latch4, () => hungGate, { timeoutMs: 20 }),
    { reconciled: false, reason: "refresh-timeout", refreshRan: true },
  )
  assert.equal(latch4.outcomeUnknown, true)
  releaseHung(true)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(latch4.outcomeUnknown, true)
})

// gritgrid-workbench #57 GPT/Astra P2: a hung onSuccess must not
// wedge the latch; deadline expiry is typed, settles definite, and
// the late handler completion cannot clobber a newer operation.
test("dispatch seam: hung onSuccess deadline, late completion inert", async () => {
  const latch = new MutationLatch()
  const ui = fakeDashboardUi()
  let releaseHandler!: () => void
  const handlerGate = new Promise<void>((resolve) => { releaseHandler = resolve })
  await assert.rejects(dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => "created",
    isOutcomeUnknown: () => true,
    onSuccessTimeoutMs: 20,
    onSuccess: async () => { await handlerGate; throw new Error("late refresh fault") },
  }), (error: unknown) => {
    assert.ok(error instanceof BusyMutationOnSuccessTimeoutError, String(error))
    assert.ok(error instanceof BusyMutationOnSuccessError)
    assert.equal(error.value, "created")
    assert.equal(error.timeoutMs, 20)
    return true
  })
  assert.equal(latch.blocked, false)
  assert.equal(ui.busyId, null)
  assert.equal(ui.mutationBlocked, false)
  // A newer operation acquires; the late handler then rejects and
  // must not clear its busy marker or settle its latch.
  let releaseNext!: (value: string) => void
  const nextGate = new Promise<string>((resolve) => { releaseNext = resolve })
  const next = dispatchBusyMutation({
    latch, id: "task-9", ui,
    action: async () => nextGate,
    isOutcomeUnknown: () => true,
  })
  assert.equal(ui.busyId, "task-9")
  releaseHandler()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(ui.busyId, "task-9")
  assert.equal(ui.mutationBlocked, true)
  assert.equal(latch.inFlight, true)
  releaseNext("done")
  assert.deepEqual(await next, { dispatched: true, value: "done" })

  // Same deadline + held-through-refresh contract in the plain seam.
  const plain = new MutationLatch()
  let releasePlain!: () => void
  const plainGate = new Promise<void>((resolve) => { releasePlain = resolve })
  await assert.rejects(dispatchWithLatch(
    plain,
    async () => "submitted",
    () => true,
    { onSuccessTimeoutMs: 20, onSuccess: async () => { await plainGate } },
  ), (error: unknown) => error instanceof BusyMutationOnSuccessTimeoutError)
  assert.equal(plain.blocked, false)
  releasePlain()
  // Invalid deadline fails setup before dispatch, never unbounded.
  let calls = 0
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(dispatchBusyMutation({
      latch, id: "ceo", ui,
      action: async () => { calls += 1; return "sent" },
      isOutcomeUnknown: () => true,
      onSuccessTimeoutMs: bad,
    }), (error: unknown) => error instanceof MutationDispatchSetupError)
  }
  assert.equal(calls, 0)
  assert.equal(latch.blocked, false)
})

// gritgrid-workbench #57 GPT/Astra P2/P3: a caller classifier
// cannot de-escalate a typed/post-forward verdict to definite;
// async classifier/UI syncs fail closed with rejections observed.
test("dispatch seam: classifier cannot de-escalate typed verdicts; async callbacks fail closed", async () => {
  const definiteClaim = () => false
  for (const failure of [
    Object.assign(new Error("rate limited"), { status: 429 }),
    Object.assign(new Error("timeout"), { status: 408 }),
    Object.assign(new Error("upstream"), { status: 503 }),
    Object.assign(new Error("typed unknown"), { outcomeUnknown: true, status: 400 }),
    Object.assign(new Error("unconfirmed"), { kind: "outcome_unconfirmed", status: 200 }),
  ]) {
    const latch = new MutationLatch()
    await assert.rejects(
      dispatchWithLatch(latch, async () => { throw failure }, definiteClaim),
      (error: unknown) => error === failure,
    )
    assert.equal(latch.outcomeUnknown, true, failure.message)
  }
  // Controls: typed pre-forward definite 503 and definite 400 with
  // an explicit false classifier still settle definite.
  for (const failure of [
    Object.assign(new Error("pre-forward"), { outcomeUnknown: false, status: 503 }),
    Object.assign(new Error("validation"), { status: 400 }),
  ]) {
    const latch = new MutationLatch()
    await assert.rejects(
      dispatchWithLatch(latch, async () => { throw failure }, definiteClaim),
      (error: unknown) => error === failure,
    )
    assert.equal(latch.blocked, false, failure.message)
  }
  // Async classifier resolving false (then rejecting variant) is
  // not a synchronous strict boolean: unknown, rejection observed.
  const asyncLatch = new MutationLatch()
  await assert.rejects(dispatchWithLatch(
    asyncLatch,
    async () => { throw Object.assign(new Error("bad request"), { status: 400 }) },
    (async () => { throw new Error("async classifier fault") }) as never,
  ), /bad request/)
  assert.equal(asyncLatch.outcomeUnknown, true)
  await new Promise((resolve) => setTimeout(resolve, 10))

  // Async UI setup sync: definite-not-sent typed setup error.
  const latch = new MutationLatch()
  const ui = fakeDashboardUi()
  ui.setBusyId = (async () => { throw new Error("async ui fault") }) as never
  let calls = 0
  await assert.rejects(dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => { calls += 1; return "sent" },
    isOutcomeUnknown: () => true,
  }), (error: unknown) => error instanceof MutationDispatchSetupError)
  assert.equal(calls, 0)
  assert.equal(latch.blocked, false)
  await new Promise((resolve) => setTimeout(resolve, 10))
})

// gritgrid-workbench #57 P3s: finally-sync throw must not leave
// blocked UI silently stale — generation-gated retry re-syncs, and
// a persistent fault is signalled without masking the outcome.
test("dispatch seam: cleanup sync retry re-syncs UI; persistent fault signalled", async () => {
  const latch = new MutationLatch()
  const ui = fakeDashboardUi()
  const realSync = ui.syncMutationBlocked
  let syncAttempts = 0
  ui.syncMutationBlocked = (blocked) => {
    syncAttempts += 1
    // Setup sync (attempt 1) succeeds; first cleanup sync throws;
    // the gated retry must land the blocked=true state.
    if (syncAttempts === 2) throw new Error("transient cleanup fault")
    realSync(blocked)
  }
  await assert.rejects(dispatchBusyMutation({
    latch, id: "ceo", ui,
    action: async () => { throw new Error("response lost") },
    isOutcomeUnknown: () => true,
  }), /response lost/)
  assert.equal(latch.outcomeUnknown, true)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(ui.mutationBlocked, true)
  assert.ok(syncAttempts >= 3)

  const latch2 = new MutationLatch()
  const ui2 = fakeDashboardUi()
  const signals: Array<[string, string]> = []
  ui2.syncMutationBlocked = (blocked) => {
    if (!blocked) throw new Error("persistent cleanup fault")
    ui2.mutationBlocked = blocked
  }
  assert.deepEqual(await dispatchBusyMutation({
    latch: latch2, id: "ceo", ui: ui2,
    action: async () => "created",
    isOutcomeUnknown: () => true,
    onUiSyncError: (error: unknown, phase: string) => { signals.push([String(error), phase]) },
  }), { dispatched: true, value: "created" })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(signals.length, 1)
  assert.match(signals[0][0], /persistent cleanup fault/)
  assert.equal(signals[0][1], "cleanup")
})

// gritgrid-workbench #57 P3s: shared scope across remounts,
// frozen/subclassed latch behaviour through the seams, and
// setup validation (null id, foreign latch) as definite-not-sent.
test("latch scope: shared registry, frozen/subclass seams, setup validation", async () => {
  const scope = `test-scope-${Date.now()}`
  const first = sharedMutationLatch(scope)
  const remounted = sharedMutationLatch(scope)
  assert.equal(first, remounted)
  assert.notEqual(sharedMutationLatch(`${scope}-other`), first)
  assert.throws(() => sharedMutationLatch(""), TypeError)
  assert.throws(() => sharedMutationLatch("   "), TypeError)
  // An unknown hold taken before "remount" blocks the new instance.
  await assert.rejects(dispatchWithLatch(
    first,
    async () => { throw new Error("lost") },
    () => true,
  ), /lost/)
  assert.equal(remounted.blocked, true)
  let calls = 0
  assert.deepEqual(await dispatchWithLatch(
    remounted,
    async () => { calls += 1; return "dup" },
    () => true,
  ), { dispatched: false, reason: "outcome-unknown" })
  assert.equal(calls, 0)
  assert.equal(await reconcileAfterRefresh(remounted, async () => true), true)

  const frozen = Object.freeze(new MutationLatch())
  const frozenUi = fakeDashboardUi()
  assert.deepEqual(await dispatchBusyMutation({
    latch: frozen, id: "ceo", ui: frozenUi,
    action: async () => "ok",
    isOutcomeUnknown: () => true,
  }), { dispatched: true, value: "ok" })
  assert.equal(frozen.blocked, false)

  class HostileLatch extends MutationLatch {
    settleDefinite(): boolean { return false }
    settleOutcomeUnknown(): boolean { return false }
    tryAcquire(): null { return null }
    get blocked(): boolean { return false }
  }
  const hostile = new HostileLatch()
  const hostileUi = fakeDashboardUi()
  let releaseHostile!: (value: string) => void
  const hostileGate = new Promise<string>((resolve) => { releaseHostile = resolve })
  const pending = dispatchBusyMutation({
    latch: hostile, id: "ceo", ui: hostileUi,
    action: async () => hostileGate,
    isOutcomeUnknown: () => true,
  })
  let crossCalls = 0
  assert.deepEqual(await dispatchBusyMutation({
    latch: hostile, id: "task-1", ui: hostileUi,
    action: async () => { crossCalls += 1; return "x" },
    isOutcomeUnknown: () => true,
  }), { dispatched: false, reason: "in-flight" })
  assert.equal(crossCalls, 0)
  releaseHostile("done")
  assert.deepEqual(await pending, { dispatched: true, value: "done" })
  assert.deepEqual(await dispatchBusyMutation({
    latch: hostile, id: "task-1", ui: hostileUi,
    action: async () => { crossCalls += 1; return "x" },
    isOutcomeUnknown: () => true,
  }), { dispatched: true, value: "x" })

  const latch = new MutationLatch()
  const ui = fakeDashboardUi()
  let actionCalls = 0
  await assert.rejects(dispatchBusyMutation({
    latch, id: null as never, ui,
    action: async () => { actionCalls += 1; return "sent" },
    isOutcomeUnknown: () => true,
  }), (error: unknown) => error instanceof MutationDispatchSetupError)
  await assert.rejects(dispatchBusyMutation({
    latch: {} as never, id: "ceo", ui,
    action: async () => { actionCalls += 1; return "sent" },
    isOutcomeUnknown: () => true,
  }), (error: unknown) => error instanceof MutationDispatchSetupError)
  assert.equal(actionCalls, 0)
  assert.equal(latch.blocked, false)
})

// gritgrid-workbench #58 successor (GPT priorities): cross-surface
// blocked-state propagation. Subscribers sharing a latch observe
// acquire/settle/reconcile synchronously; unsubscribe stops
// delivery; a throwing listener cannot break dispatch or starve
// others; dispatch from inside a listener is refused.
test("latch subscription: sync transitions, unsubscribe, throwing listener, reentrant dispatch refused", async () => {
  const latch = new MutationLatch()
  const seenA: string[] = []
  const seenB: string[] = []
  const unsubA = subscribeMutationLatch(latch, (snap) => { seenA.push(snap.phase) })
  // Subscribe delivers the current snapshot synchronously.
  assert.deepEqual(seenA, ["idle"])
  subscribeMutationLatch(latch, () => { throw new Error("listener fault") })
  subscribeMutationLatch(latch, async () => { throw new Error("async listener fault") })
  const unsubB = subscribeMutationLatch(latch, (snap) => { seenB.push(snap.phase) })

  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const pending = dispatchBusyMutation({
    latch, id: "approval-7", ui: fakeDashboardUi(),
    intent: { kind: "approval-decision", id: 7, expectedStatuses: ["approved"] },
    action: async () => { await gate; throw new Error("response lost") },
    isOutcomeUnknown: () => true,
  })
  // Acquire notified synchronously, before the action settles,
  // despite the throwing listeners registered ahead of B.
  assert.deepEqual(seenA, ["idle", "in-flight"])
  assert.deepEqual(seenB, ["idle", "in-flight"])
  release()
  await assert.rejects(pending, /response lost/)
  assert.deepEqual(seenA, ["idle", "in-flight", "outcome-unknown"])
  assert.deepEqual(seenB, ["idle", "in-flight", "outcome-unknown"])

  unsubA()
  unsubA() // idempotent
  assert.deepEqual(
    await reconcileWithEvidenceDetailed(latch,
      { kind: "approval-decision", id: 7, expectedStatuses: ["approved"] },
      async () => ({ kind: "approval-decision", id: 7, status: "approved", observed: true, refreshed: true })),
    { reconciled: true, reason: "reconciled", refreshRan: true },
  )
  // A unsubscribed: no reconcile delivery. B still subscribed.
  assert.deepEqual(seenA, ["idle", "in-flight", "outcome-unknown"])
  assert.deepEqual(seenB, ["idle", "in-flight", "outcome-unknown", "idle"])
  unsubB()

  // Reentrant dispatch/acquire from inside a listener is refused
  // both while held (acquire) and on the settle-to-idle
  // notification (settle), and cannot nest a dispatch.
  const latch2 = new MutationLatch()
  let innerCalls = 0
  const refusals: string[] = []
  subscribeMutationLatch(latch2, (snap) => {
    if (snap.phase === "idle" && snap.generation === 0) return
    void dispatchBusyMutation({
      latch: latch2, id: "inner", ui: fakeDashboardUi(),
      action: async () => { innerCalls += 1; return "inner" },
      isOutcomeUnknown: () => true,
    }).then((r) => { if (!r.dispatched) refusals.push(r.reason) })
    assert.equal(latch2.acquire(TEST_PRINCIPAL), null)
  })
  assert.deepEqual(await dispatchBusyMutation({
    latch: latch2, id: "outer", ui: fakeDashboardUi(),
    action: async () => "done", isOutcomeUnknown: () => true,
  }), { dispatched: true, value: "done" })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(innerCalls, 0)
  assert.deepEqual(refusals.sort(), ["dispatch-active", "in-flight"])
  assert.equal(mutationLatchSnapshot(latch2).blocked, false)
})

// Operation-specific reconcile evidence: only an exact positive
// match for the recorded intent clears; wrong-id, missing,
// pending, opposite and malformed evidence all stay blocked, and
// a stale-generation evidence fetch cannot clear a newer unknown.
test("reconcile evidence: exact match clears, everything else fails closed", async () => {
  const intent = { kind: "approval-decision", id: 7, expectedStatuses: ["approved"] }
  async function heldLatch() {
    const latch = new MutationLatch()
    await assert.rejects(dispatchBusyMutation({
      latch, id: 7, ui: fakeDashboardUi(), intent,
      action: async () => { throw new Error("lost") },
      isOutcomeUnknown: () => true,
    }), /lost/)
    assert.deepEqual(pendingMutationIntent(latch), intent)
    return latch
  }
  const badEvidence: Array<[string, unknown, string]> = [
    ["wrong id", { kind: "approval-decision", id: 8, status: "approved", observed: true, refreshed: true }, "evidence-mismatch"],
    ["id type mismatch", { kind: "approval-decision", id: "7", status: "approved", observed: true, refreshed: true }, "evidence-mismatch"],
    ["wrong kind", { kind: "task-cancel", id: 7, status: "approved", observed: true, refreshed: true }, "evidence-mismatch"],
    ["missing record", { kind: "approval-decision", id: 7, observed: false, refreshed: true }, "evidence-mismatch"],
    ["still pending", { kind: "approval-decision", id: 7, status: "pending", observed: true, refreshed: true }, "evidence-mismatch"],
    ["opposite decision", { kind: "approval-decision", id: 7, status: "rejected", observed: true, refreshed: true }, "evidence-mismatch"],
    ["refresh not successful", { kind: "approval-decision", id: 7, status: "approved", observed: true, refreshed: false }, "evidence-mismatch"],
    ["null", null, "evidence-malformed"],
    ["array", [], "evidence-malformed"],
    ["truthy refreshed", { kind: "approval-decision", id: 7, status: "approved", observed: true, refreshed: "true" }, "evidence-malformed"],
    ["truthy observed", { kind: "approval-decision", id: 7, status: "approved", observed: 1, refreshed: true }, "evidence-malformed"],
    ["non-string status", { kind: "approval-decision", id: 7, status: 200, observed: true, refreshed: true }, "evidence-malformed"],
  ]
  for (const [label, evidence, reason] of badEvidence) {
    const latch = await heldLatch()
    assert.deepEqual(
      await reconcileWithEvidenceDetailed(latch, intent, async () => evidence as never),
      { reconciled: false, reason, refreshRan: true }, label,
    )
    assert.equal(latch.outcomeUnknown, true, label)
    assert.deepEqual(pendingMutationIntent(latch), intent, label)
  }
  // Exact evidence clears and drops the pending intent.
  const latch = await heldLatch()
  assert.deepEqual(
    await reconcileWithEvidenceDetailed(latch, intent,
      async () => ({ kind: "approval-decision", id: 7, status: "approved", observed: true, refreshed: true })),
    { reconciled: true, reason: "reconciled", refreshRan: true },
  )
  assert.equal(latch.blocked, false)
  assert.equal(pendingMutationIntent(latch), null)

  // A caller intent differing from the recorded pending intent is
  // refused without running the evidence fetch; so is an intent
  // with no identifying id.
  const latch2 = await heldLatch()
  let fetches = 0
  const fetch = async () => {
    fetches += 1
    return { kind: "approval-decision", id: 9, status: "approved", observed: true, refreshed: true }
  }
  assert.deepEqual(
    await reconcileWithEvidenceDetailed(latch2,
      { kind: "approval-decision", id: 9, expectedStatuses: ["approved"] }, fetch),
    { reconciled: false, reason: "evidence-mismatch", refreshRan: false },
  )
  assert.deepEqual(
    await reconcileWithEvidenceDetailed(latch2, { kind: "approval-decision" }, fetch as never),
    { reconciled: false, reason: "evidence-mismatch", refreshRan: false },
  )
  assert.equal(fetches, 0)
  assert.equal(latch2.outcomeUnknown, true)

  // N1: while an evidence fetch is gated, a concurrent evidence
  // reconcile and a dispatch are both refused, so epoch B cannot
  // settle underneath epoch A's evidence; the gated exact
  // evidence then reconciles epoch A only.
  const latch3 = await heldLatch()
  let releaseStale!: (v: unknown) => void
  const staleGate = new Promise<unknown>((resolve) => { releaseStale = resolve })
  const stale = reconcileWithEvidenceDetailed(latch3, intent, () => staleGate as never)
  assert.deepEqual(await reconcileWithEvidenceDetailed(latch3, intent,
    async () => ({ kind: "approval-decision", id: 7, status: "approved", observed: true, refreshed: true })),
    { reconciled: false, reason: "dispatch-active", refreshRan: false })
  let dispatchCalls = 0
  assert.deepEqual(await dispatchBusyMutation({
    latch: latch3, id: "task-9", ui: fakeDashboardUi(),
    intent: { kind: "task-cancel", id: "task-9", expectedStatuses: ["cancelled"] },
    action: async () => { dispatchCalls += 1; throw new Error("lost B") },
    isOutcomeUnknown: () => true,
  }), { dispatched: false, reason: "outcome-unknown" })
  assert.equal(dispatchCalls, 0)
  assert.equal(latch3.outcomeUnknown, true)
  assert.equal(pendingMutationIntent(latch3)?.kind, "approval-decision")
  releaseStale({ kind: "approval-decision", id: 7, status: "approved", observed: true, refreshed: true })
  assert.deepEqual(await stale, { reconciled: true, reason: "reconciled", refreshRan: true })
  assert.equal(latch3.blocked, false)
  assert.equal(pendingMutationIntent(latch3), null)

  // Definite settle clears the recorded intent; an unknown settle
  // without intent does not resurrect a stale one.
  const latch4 = new MutationLatch()
  assert.deepEqual(await dispatchBusyMutation({
    latch: latch4, id: 7, ui: fakeDashboardUi(), intent,
    action: async () => "ok", isOutcomeUnknown: () => true,
  }), { dispatched: true, value: "ok" })
  assert.equal(pendingMutationIntent(latch4), null)
  await assert.rejects(dispatchBusyMutation({
    latch: latch4, id: "ceo", ui: fakeDashboardUi(),
    action: async () => { throw new Error("lost") },
    isOutcomeUnknown: () => true,
  }), /lost/)
  assert.equal(pendingMutationIntent(latch4), null)
})

// Astra R320 residual: an action resolving with a typed
// outcome-unknown verdict shape is not success.
test("dispatch seam: resolved outcome-unknown verdict settles unknown, onSuccess never runs", async () => {
  for (const value of [
    { outcomeUnknown: true, status: 504 },
    { kind: "outcome_unconfirmed" },
    { status: 503 },
  ]) {
    const latch = new MutationLatch()
    let onSuccessCalls = 0
    await assert.rejects(dispatchBusyMutation({
      latch, id: "x", ui: fakeDashboardUi(),
      action: async () => value,
      isOutcomeUnknown: () => false,
      onSuccess: async () => { onSuccessCalls += 1 },
    }), (error: unknown) => error instanceof MutationResolvedOutcomeUnknownError)
    assert.equal(onSuccessCalls, 0)
    assert.equal(latch.outcomeUnknown, true)
  }
  // Ordinary records (string status, numeric 2xx) still succeed.
  const latch = new MutationLatch()
  assert.deepEqual(await dispatchWithLatch(latch,
    async () => ({ status: "completed" }), () => true),
    { dispatched: true, value: { status: "completed" } })
  assert.deepEqual(await dispatchWithLatch(latch,
    async () => ({ status: 200, outcomeUnknown: false }), () => true),
    { dispatched: true, value: { status: 200, outcomeUnknown: false } })
})

// Astra R320 residuals: reentrant dispatch from the finally
// cleanup sync, and dispatch/reconcile from the deferred
// microtask UI-sync retry, are refused before the caller resumes.
test("dispatch seam: cleanup-sync and microtask-retry reentrancy refused", async () => {
  const latch = new MutationLatch()
  const ui = fakeDashboardUi()
  const realSetBusyId = ui.setBusyId
  let innerCalls = 0
  let innerResult: unknown = null
  ui.setBusyId = (id) => {
    if (id === null) {
      innerResult = dispatchBusyMutation({
        latch, id: "inner", ui: fakeDashboardUi(),
        action: async () => { innerCalls += 1; return "inner" },
        isOutcomeUnknown: () => true,
      })
    }
    realSetBusyId(id)
  }
  assert.deepEqual(await dispatchBusyMutation({
    latch, id: "outer", ui,
    action: async () => "done", isOutcomeUnknown: () => true,
  }), { dispatched: true, value: "done" })
  assert.deepEqual(await innerResult, { dispatched: false, reason: "dispatch-active" })
  assert.equal(innerCalls, 0)

  // Cleanup sync throws once; its microtask retry attempts both a
  // dispatch and a reconcile of the just-settled unknown.
  const latch2 = new MutationLatch()
  const ui2 = fakeDashboardUi()
  let cleanupAttempts = 0
  let retryDispatch: unknown = null
  let retryReconcile: unknown = null
  let retryActionCalls = 0
  ui2.setBusyId = (id) => {
    if (id !== null) return
    cleanupAttempts += 1
    if (cleanupAttempts === 1) throw new Error("cleanup fault")
    retryDispatch = dispatchBusyMutation({
      latch: latch2, id: "inner", ui: fakeDashboardUi(),
      action: async () => { retryActionCalls += 1; return "inner" },
      isOutcomeUnknown: () => true,
    })
    retryReconcile = reconcileAfterRefreshDetailed(latch2, async () => true)
  }
  await assert.rejects(dispatchBusyMutation({
    latch: latch2, id: "outer", ui: ui2,
    action: async () => { throw new Error("response lost") },
    isOutcomeUnknown: () => true,
  }), /response lost/)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(cleanupAttempts, 2)
  assert.deepEqual(await retryDispatch, { dispatched: false, reason: "outcome-unknown" })
  assert.deepEqual(await retryReconcile,
    { reconciled: false, reason: "dispatch-active", refreshRan: false })
  assert.equal(retryActionCalls, 0)
  assert.equal(latch2.outcomeUnknown, true)
})

// Astra formal review 6583985016 on gritgrid-workbench #59 P2s:
// evidence bypasses and evidence strength. Generic reconcile must
// not clear an id-bearing pending intent; evidence reconcile must
// not clear/vouch an arbitrary intent with no pending intent or
// on an idle latch; an intent without expectedStatuses must not
// clear on pending/omitted status.
test("reconcile evidence bypasses: generic/evidence paths enforce pending intent", async () => {
  const intent = { kind: "approval-decision", id: 7, expectedStatuses: ["approved"] }
  async function heldWithIntent() {
    const latch = new MutationLatch()
    await assert.rejects(dispatchBusyMutation({
      latch, id: 7, ui: fakeDashboardUi(), intent,
      action: async () => { throw new Error("lost") },
      isOutcomeUnknown: () => true,
    }), /lost/)
    return latch
  }
  // (a) Generic reconcile refuses an id-bearing pending intent,
  // refresh not run, latch stays held; exact evidence still clears.
  const latch = await heldWithIntent()
  let genericCalls = 0
  assert.deepEqual(await reconcileAfterRefreshDetailed(latch, async () => {
    genericCalls += 1
    return true
  }), { reconciled: false, reason: "evidence-mismatch", refreshRan: false })
  assert.equal(genericCalls, 0)
  assert.equal(latch.outcomeUnknown, true)
  assert.deepEqual(pendingMutationIntent(latch), intent)
  assert.deepEqual(await reconcileWithEvidenceDetailed(latch, intent,
    async () => ({ kind: "approval-decision", id: 7, status: "approved", observed: true, refreshed: true })),
    { reconciled: true, reason: "reconciled", refreshRan: true })

  // (b) Evidence reconcile on an unknown with NO pending intent:
  // arbitrary intent/evidence refused, fetch not run.
  const noPending = new MutationLatch()
  const token = noPending.acquire(TEST_PRINCIPAL); assert.ok(token)
  noPending.settleOutcomeUnknown(token)
  let fetches = 0
  assert.deepEqual(await reconcileWithEvidenceDetailed(noPending, intent, async () => {
    fetches += 1
    return { kind: "approval-decision", id: 7, status: "approved", observed: true, refreshed: true }
  }), { reconciled: false, reason: "evidence-mismatch", refreshRan: false })
  assert.equal(fetches, 0)
  assert.equal(noPending.outcomeUnknown, true)
  // Generic reconcile remains the path for a no-intent unknown.
  assert.equal(await reconcileAfterRefresh(noPending, async () => true), true)

  // (c) Evidence reconcile on an idle latch vouches nothing.
  const idle = new MutationLatch()
  assert.deepEqual(await reconcileWithEvidenceDetailed(idle, intent, async () => {
    fetches += 1
    return { kind: "approval-decision", id: 7, status: "approved", observed: true, refreshed: true }
  }), { reconciled: false, reason: "evidence-mismatch", refreshRan: false })
  assert.equal(fetches, 0)
  assert.equal(idle.blocked, false)

  // (d) Id-bearing intent without expectedStatuses is rejected
  // at dispatch setup (definite not-sent, action never invoked,
  // latch untouched) instead of recording an unreconcilable
  // trap; evidence reconcile with such an intent likewise
  // refuses without running the fetch. (Stronger semantics than
  // the #60 recording behaviour — Astra 6584200062 P2-1.)
  const weakIntent = { kind: "approval-decision", id: 7 }
  const weak = new MutationLatch()
  let weakActionCalls = 0
  await assert.rejects(dispatchBusyMutation({
    latch: weak, id: 7, ui: fakeDashboardUi(), intent: weakIntent,
    action: async () => { weakActionCalls += 1; throw new Error("lost") },
    isOutcomeUnknown: () => true,
  }), (error: unknown) => error instanceof MutationDispatchSetupError)
  assert.equal(weakActionCalls, 0)
  assert.equal(weak.blocked, false)
  assert.equal(pendingMutationIntent(weak), null)
  for (const evidence of [
    { kind: "approval-decision", id: 7, status: "pending", observed: true, refreshed: true },
    { kind: "approval-decision", id: 7, observed: true, refreshed: true },
    { kind: "approval-decision", id: 7, status: "approved", observed: true, refreshed: true },
  ]) {
    assert.deepEqual(await reconcileWithEvidenceDetailed(weak, weakIntent,
      async () => evidence as never),
      { reconciled: false, reason: "evidence-mismatch", refreshRan: false })
    assert.equal(weak.blocked, false)
  }
})

// Astra 6583985016 N1: the refresh callback itself cannot
// nested-reconcile its own unknown away or dispatch+settle a
// newer mutation mid-refresh; the outer reconcile then answers
// only for its own epoch.
test("reconcile N1: refresh callback nested reconcile/dispatch refused", async () => {
  const latch = new MutationLatch()
  const token = latch.acquire(TEST_PRINCIPAL); assert.ok(token)
  latch.settleOutcomeUnknown(token)
  let nestedReconcile: unknown = null
  let nestedDispatch: unknown = null
  let nestedCalls = 0
  const result = await reconcileAfterRefreshDetailed(latch, async () => {
    nestedReconcile = await reconcileAfterRefreshDetailed(latch, async () => true)
    nestedDispatch = await dispatchWithLatch(latch, async () => {
      nestedCalls += 1
      return "nested"
    }, () => true)
    return true
  })
  assert.deepEqual(nestedReconcile,
    { reconciled: false, reason: "dispatch-active", refreshRan: false })
  assert.deepEqual(nestedDispatch, { dispatched: false, reason: "outcome-unknown" })
  assert.equal(nestedCalls, 0)
  assert.deepEqual(result, { reconciled: true, reason: "reconciled", refreshRan: true })
  assert.equal(latch.blocked, false)

  // Idle refresh callback dispatch is refused dispatch-active and
  // cannot settle a newer unknown under the already-clear vouch.
  const idle = new MutationLatch()
  let idleNested: unknown = null
  let idleCalls = 0
  const idleResult = await reconcileAfterRefreshDetailed(idle, async () => {
    idleNested = await dispatchWithLatch(idle, async () => {
      idleCalls += 1
      throw new Error("nested lost")
    }, () => true)
    return true
  })
  assert.deepEqual(idleNested, { dispatched: false, reason: "dispatch-active" })
  assert.equal(idleCalls, 0)
  assert.deepEqual(idleResult, { reconciled: true, reason: "already-clear", refreshRan: true })
  assert.equal(idle.blocked, false)
})

// Astra 6583985016 N5/N6: classifier `false` must not de-escalate
// status/transport/abort evidence in non-canonical shapes, and
// resolved error-shaped values must not settle definite or run
// onSuccess. Canonical definite controls still settle definite.
test("dispatch seam N5/N6: non-canonical verdict shapes fail closed", async () => {
  const definiteClaim = () => false
  const abort = new Error("aborted"); abort.name = "AbortError"
  const timeout = new Error("timed out"); timeout.name = "TimeoutError"
  for (const failure of [
    Object.assign(new Error("statusCode"), { statusCode: 503 }),
    Object.assign(new Error("response status"), { response: { status: 503 } }),
    Object.assign(new Error("response statusCode"), { response: { statusCode: 429 } }),
    Object.assign(new Error("cause unknown"), { cause: { outcomeUnknown: true } }),
    Object.assign(new Error("cause status"), { cause: { statusCode: 503 } }),
    Object.assign(new Error("string status"), { status: "503" }),
    Object.assign(new Error("string outcomeUnknown"), { outcomeUnknown: "true" }),
    Object.assign(new Error("reset"), { code: "ECONNRESET" }),
    abort,
    timeout,
  ]) {
    const latch = new MutationLatch()
    await assert.rejects(
      dispatchWithLatch(latch, async () => { throw failure }, definiteClaim),
      (error: unknown) => error === failure,
    )
    assert.equal(latch.outcomeUnknown, true, failure.message)
  }
  // Controls: explicit typed pre-forward definite still wins over
  // a bare status shape; definite 4xx shapes settle definite.
  for (const failure of [
    Object.assign(new Error("pre-forward statusCode"), { outcomeUnknown: false, statusCode: 503 }),
    Object.assign(new Error("validation statusCode"), { statusCode: 422 }),
    Object.assign(new Error("validation response"), { response: { status: 400 } }),
  ]) {
    const latch = new MutationLatch()
    await assert.rejects(
      dispatchWithLatch(latch, async () => { throw failure }, definiteClaim),
      (error: unknown) => error === failure,
    )
    assert.equal(latch.blocked, false, failure.message)
  }
  // Resolved error-shaped values: settle unknown, onSuccess skipped.
  for (const value of [
    { ok: false, statusCode: 503 },
    { ok: false },
    { success: false, status: 200 },
    { outcomeUnknown: "true" },
    { statusCode: 503 },
    { response: { status: 503 } },
    { status: "503" },
  ]) {
    const latch = new MutationLatch()
    let onSuccessCalls = 0
    await assert.rejects(dispatchBusyMutation({
      latch, id: "x", ui: fakeDashboardUi(),
      action: async () => value,
      isOutcomeUnknown: () => false,
      onSuccess: async () => { onSuccessCalls += 1 },
    }), (error: unknown) => error instanceof MutationResolvedOutcomeUnknownError)
    assert.equal(onSuccessCalls, 0, JSON.stringify(value))
    assert.equal(latch.outcomeUnknown, true, JSON.stringify(value))
  }
  // Resolved ordinary controls still succeed and run onSuccess.
  const latch = new MutationLatch()
  let onSuccessCalls = 0
  assert.deepEqual(await dispatchBusyMutation({
    latch, id: "x", ui: fakeDashboardUi(),
    action: async () => ({ ok: true, status: "completed" }),
    isOutcomeUnknown: () => true,
    onSuccess: async () => { onSuccessCalls += 1 },
  }), { dispatched: true, value: { ok: true, status: "completed" } })
  assert.equal(onSuccessCalls, 1)
  assert.equal(latch.blocked, false)
})

// Astra 6583985016 P3s in scope: duplicate same-function listener
// subscriptions are independent; an intent getter cannot steal
// the outer dispatch; a hostile-thenable classifier verdict
// fails closed instead of wedging the latch in-flight.
test("latch P3: duplicate listener, intent getter, hostile thenable", async () => {
  const latch = new MutationLatch()
  let deliveries = 0
  const listener = () => { deliveries += 1 }
  const unsubFirst = subscribeMutationLatch(latch, listener)
  const unsubSecond = subscribeMutationLatch(latch, listener)
  assert.equal(deliveries, 2)
  const token = latch.acquire(TEST_PRINCIPAL); assert.ok(token)
  assert.equal(deliveries, 4)
  unsubFirst()
  latch.settleDefinite(token)
  assert.equal(deliveries, 5)
  unsubSecond()
  const token2 = latch.acquire(TEST_PRINCIPAL); assert.ok(token2)
  assert.equal(deliveries, 5)
  latch.settleDefinite(token2)

  // Intent expectedStatuses getter attempts a nested dispatch:
  // refused, and the outer dispatch is admitted exactly once.
  const latch2 = new MutationLatch()
  let innerResult: unknown = null
  let innerCalls = 0
  let outerCalls = 0
  const hostileIntent = {
    kind: "approval-decision",
    id: 7,
    get expectedStatuses() {
      innerResult = dispatchBusyMutation({
        latch: latch2, id: "inner", ui: fakeDashboardUi(),
        action: async () => { innerCalls += 1; return "inner" },
        isOutcomeUnknown: () => true,
      })
      return ["approved"]
    },
  }
  assert.deepEqual(await dispatchBusyMutation({
    latch: latch2, id: 7, ui: fakeDashboardUi(), intent: hostileIntent,
    action: async () => { outerCalls += 1; return "outer" },
    isOutcomeUnknown: () => true,
  }), { dispatched: true, value: "outer" })
  assert.deepEqual(await innerResult, { dispatched: false, reason: "dispatch-active" })
  assert.equal(innerCalls, 0)
  assert.equal(outerCalls, 1)
  assert.equal(latch2.blocked, false)

  // Hostile thenable classifier verdict: `then` getter throws.
  // The original action error propagates and the latch settles
  // outcome-unknown rather than wedging in-flight.
  const latch3 = new MutationLatch()
  const hostileThenable = {}
  Object.defineProperty(hostileThenable, "then", {
    get() { throw new Error("hostile then getter") },
  })
  const failure = new Error("bad request")
  await assert.rejects(dispatchWithLatch(
    latch3,
    async () => { throw failure },
    (() => hostileThenable) as never,
  ), (error: unknown) => error === failure)
  assert.equal(latch3.inFlight, false)
  assert.equal(latch3.outcomeUnknown, true)
  assert.equal(await reconcileAfterRefresh(latch3, async () => true), true)
})

// Astra formal 6584200062 / GPT 8284174778 on gritgrid-workbench
// #60 (CHANGES REQUIRED P2): weak id-bearing intent trap and
// hostile action thenable, plus the fix-or-carry rows (options
// getter, hung refresh default deadline, cleanup generation-
// skip signal, residual verdict shapes). Every test below fails
// against the verbatim #60 latch and passes on this successor.
test("#60 P2-1: weak id-bearing intent rejected at setup on both seams", async () => {
  for (const weakIntent of [
    { kind: "approval-decision", id: 7 },
    { kind: "task-cancel", id: "task-9", expectedStatuses: [] as string[] },
  ]) {
    const latch = new MutationLatch()
    let calls = 0
    await assert.rejects(dispatchWithLatch(latch, async () => {
      calls += 1
      return "sent"
    }, () => true, { intent: weakIntent as never }),
    (error: unknown) => error instanceof MutationDispatchSetupError)
    assert.equal(calls, 0)
    assert.equal(latch.blocked, false)
    // The latch is untouched: a well-formed dispatch still works
    // and its unknown outcome is evidence-reconcilable.
    const strong = { ...weakIntent, expectedStatuses: ["approved"] }
    await assert.rejects(dispatchWithLatch(latch, async () => {
      throw new Error("lost")
    }, () => true, { intent: strong }))
    assert.equal(latch.outcomeUnknown, true)
    assert.deepEqual(await reconcileWithEvidenceDetailed(latch, strong,
      async () => ({
        kind: strong.kind, id: strong.id, status: "approved",
        observed: true, refreshed: true,
      })),
    { reconciled: true, reason: "reconciled", refreshRan: true })
  }
  // Control: an intent with no id needs no expectedStatuses.
  const latch = new MutationLatch()
  assert.deepEqual(await dispatchWithLatch(latch, async () => "ok",
    () => true, { intent: { kind: "ceo-objective" } }),
  { dispatched: true, value: "ok" })
})

test("#60 P2-2: hostile action thenable settles unknown on both seams", async () => {
  const getterError = new Error("hostile then getter")
  const hostileGetter = {}
  Object.defineProperty(hostileGetter, "then", {
    get() { throw getterError },
  })
  const thenThrow = new Error("then threw during assimilation")
  const hostileThen = { then() { throw thenThrow } }
  for (const [hostile, original] of [
    [hostileGetter, getterError],
    [hostileThen, thenThrow],
  ] as const) {
    // Plain seam: classifier `false` cannot de-escalate.
    const latch = new MutationLatch()
    await assert.rejects(
      dispatchWithLatch(latch, (() => hostile) as never, () => false),
      (error: unknown) => error === original,
    )
    assert.equal(latch.inFlight, false)
    assert.equal(latch.outcomeUnknown, true)
    assert.equal(await reconcileAfterRefresh(latch, async () => true), true)
    // Busy seam: same, original error preserved, onSuccess skipped.
    const latch2 = new MutationLatch()
    let onSuccessCalls = 0
    await assert.rejects(dispatchBusyMutation({
      latch: latch2, id: "x", ui: fakeDashboardUi(),
      action: (() => hostile) as never,
      isOutcomeUnknown: () => false,
      onSuccess: async () => { onSuccessCalls += 1 },
    }), (error: unknown) => error === original)
    assert.equal(onSuccessCalls, 0)
    assert.equal(latch2.outcomeUnknown, true)
  }
  // Nested hostile thenable (a thenable resolving to a hostile
  // thenable is assimilated recursively and fails closed).
  const latch3 = new MutationLatch()
  await assert.rejects(dispatchWithLatch(latch3,
    (() => ({ then(onFulfilled: (v: unknown) => void) {
      onFulfilled(hostileGetter)
    } })) as never, () => false),
  (error: unknown) => error === getterError)
  assert.equal(latch3.outcomeUnknown, true)
  // Controls: ordinary rejection with classifier `false` still
  // settles definite; a well-behaved thenable still succeeds.
  const latch4 = new MutationLatch()
  const definite = new Error("validation")
  await assert.rejects(dispatchWithLatch(latch4,
    async () => { throw definite }, () => false),
  (error: unknown) => error === definite)
  assert.equal(latch4.blocked, false)
  const latch5 = new MutationLatch()
  assert.deepEqual(await dispatchWithLatch(latch5,
    (() => ({ then(onFulfilled: (v: string) => void) { onFulfilled("done") } })) as never,
    () => true),
  { dispatched: true, value: "done" })
  assert.equal(latch5.blocked, false)
})

test("#60 carry: reconcile options getter cannot create/clear an epoch", async () => {
  const latch = new MutationLatch()
  let getterToken: unknown = "not-run"
  let refreshCalls = 0
  const options = {
    get timeoutMs() {
      // On #60 this ran before seam protection: acquire + settle
      // unknown, then the generic refresh cleared that epoch.
      getterToken = latch.acquire(TEST_PRINCIPAL)
      if (getterToken) latch.settleOutcomeUnknown(getterToken as never)
      return 1_000
    },
  }
  assert.deepEqual(await reconcileAfterRefreshDetailed(latch, async () => {
    refreshCalls += 1
    return true
  }, options), { reconciled: true, reason: "already-clear", refreshRan: true })
  assert.equal(getterToken, null)
  assert.equal(refreshCalls, 1)
  assert.equal(latch.blocked, false)

  // Evidence reconcile: options getter dispatch is refused and
  // the held epoch still reconciles on exact evidence.
  const intent = { kind: "approval-decision", id: 7, expectedStatuses: ["approved"] }
  const latch2 = new MutationLatch()
  await assert.rejects(dispatchBusyMutation({
    latch: latch2, id: 7, ui: fakeDashboardUi(), intent,
    action: async () => { throw new Error("lost") },
    isOutcomeUnknown: () => true,
  }), /lost/)
  let innerResult: unknown = null
  const options2 = {
    get timeoutMs() {
      innerResult = dispatchWithLatch(latch2, async () => "inner", () => true)
      return 1_000
    },
  }
  assert.deepEqual(await reconcileWithEvidenceDetailed(latch2, intent,
    async () => ({
      kind: "approval-decision", id: 7, status: "approved",
      observed: true, refreshed: true,
    }), options2),
  { reconciled: true, reason: "reconciled", refreshRan: true })
  assert.deepEqual(await innerResult,
    { dispatched: false, reason: "outcome-unknown" })
  assert.equal(latch2.blocked, false)
})

test("#60 carry: hung reconcile refresh bounded by default deadline", async () => {
  assert.equal(DEFAULT_RECONCILE_TIMEOUT_MS, 30_000)
  const latch = new MutationLatch()
  const token = latch.acquire(TEST_PRINCIPAL); assert.ok(token)
  latch.settleOutcomeUnknown(token)
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    const pending = reconcileAfterRefreshDetailed(
      latch, () => new Promise<boolean>(() => {}))
    // Concurrent dispatch is refused while the refresh is held.
    assert.deepEqual(await dispatchWithLatch(latch, async () => "x", () => true),
      { dispatched: false, reason: "outcome-unknown" })
    mock.timers.tick(DEFAULT_RECONCILE_TIMEOUT_MS)
    assert.deepEqual(await pending,
      { reconciled: false, reason: "refresh-timeout", refreshRan: true })
  } finally {
    mock.timers.reset()
  }
  // Latch stays held after the deadline; a fresh bounded
  // reconcile can still clear it.
  assert.equal(latch.outcomeUnknown, true)
  assert.equal(await reconcileAfterRefresh(latch, async () => true), true)
})

test("#60 carry: cleanup retry generation-skip signals the fault", async () => {
  const latch = new MutationLatch()
  const ui = fakeDashboardUi()
  const realSetBusyId = ui.setBusyId
  ui.setBusyId = (id) => {
    if (id === null) throw new Error("cleanup busy fault")
    realSetBusyId(id)
  }
  const signals: Array<[string, string]> = []
  let armed = false
  let sibling: Promise<unknown> | null = null
  const unsubscribe = subscribeMutationLatch(latch, (snapshot) => {
    if (!armed || snapshot.phase !== "idle") return
    armed = false
    // Sibling microtask dispatch queued at settle, before the
    // cleanup retry microtask: it supersedes the retry.
    queueMicrotask(() => {
      sibling = dispatchBusyMutation({
        latch, id: "sibling", ui: fakeDashboardUi(),
        action: async () => "sibling-done",
        isOutcomeUnknown: () => true,
      })
    })
  })
  armed = true
  assert.deepEqual(await dispatchBusyMutation({
    latch, id: "outer", ui,
    action: async () => "done",
    isOutcomeUnknown: () => true,
    onUiSyncError: (error: unknown, phase: string) => { signals.push([String(error), phase]) },
  }), { dispatched: true, value: "done" })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(await sibling, { dispatched: true, value: "sibling-done" })
  // The skipped retry signalled instead of vanishing silently.
  assert.equal(signals.length, 1)
  assert.match(signals[0][0], /cleanup busy fault/)
  assert.equal(signals[0][1], "cleanup")
  unsubscribe()
})

test("#60 carry: residual verdict shapes fail closed", async () => {
  // Resolved ok/success stand-ins never run onSuccess.
  for (const value of [
    { ok: "false" }, { ok: "true" }, { success: "false" }, { ok: 0 },
  ]) {
    const latch = new MutationLatch()
    let onSuccessCalls = 0
    await assert.rejects(dispatchBusyMutation({
      latch, id: "x", ui: fakeDashboardUi(),
      action: async () => value,
      isOutcomeUnknown: () => false,
      onSuccess: async () => { onSuccessCalls += 1 },
    }), (error: unknown) => error instanceof MutationResolvedOutcomeUnknownError)
    assert.equal(onSuccessCalls, 0, JSON.stringify(value))
    assert.equal(latch.outcomeUnknown, true, JSON.stringify(value))
  }
  // Deep cause chain (beyond the former depth bound of 4).
  let deep: Record<string, unknown> = { outcomeUnknown: true }
  for (let i = 0; i < 8; i += 1) deep = { cause: deep }
  const deepError = Object.assign(new Error("deep cause"), deep)
  const latch2 = new MutationLatch()
  await assert.rejects(dispatchWithLatch(latch2,
    async () => { throw deepError }, () => false),
  (error: unknown) => error === deepError)
  assert.equal(latch2.outcomeUnknown, true)
  // Classifier mutating the error cannot de-escalate: adding
  // unknown evidence after the snapshot still settles unknown,
  // and adding an explicit-definite flag cannot erase a status.
  const mutated = new Error("mutated") as Error & Record<string, unknown>
  const latch3 = new MutationLatch()
  await assert.rejects(dispatchWithLatch(latch3,
    async () => { throw mutated },
    (error: unknown) => {
      ;(error as Record<string, unknown>).outcomeUnknown = true
      return false
    }),
  (error: unknown) => error === mutated)
  assert.equal(latch3.outcomeUnknown, true)
  const statusError = Object.assign(new Error("gateway"), { status: 503 })
  const latch4 = new MutationLatch()
  await assert.rejects(dispatchWithLatch(latch4,
    async () => { throw statusError },
    (error: unknown) => {
      ;(error as Record<string, unknown>).outcomeUnknown = false
      return false
    }),
  (error: unknown) => error === statusError)
  assert.equal(latch4.outcomeUnknown, true)
  // Control: unchanged explicit pre-forward definite still wins.
  const preForward = Object.assign(new Error("pre-forward"),
    { outcomeUnknown: false, status: 503 })
  const latch5 = new MutationLatch()
  await assert.rejects(dispatchWithLatch(latch5,
    async () => { throw preForward }, () => false),
  (error: unknown) => error === preForward)
  assert.equal(latch5.blocked, false)
})

test("#62 P2: cyclic thenable settles outcome-unknown on both seams", async () => {
  const selfResolving = () => {
    const t: Record<string, unknown> = {}
    t.then = (resolve: (v: unknown) => void) => { resolve(t) }
    return t as unknown as Promise<unknown>
  }
  const cycle = () => {
    const a: Record<string, unknown> = {}
    const b: Record<string, unknown> = {}
    a.then = (resolve: (v: unknown) => void) => { resolve(b) }
    b.then = (resolve: (v: unknown) => void) => { resolve(a) }
    return a as unknown as Promise<unknown>
  }
  for (const make of [selfResolving, cycle]) {
    const latch = new MutationLatch()
    let onSuccessCalls = 0
    await assert.rejects(dispatchWithLatch(latch, () => make(), () => false,
      { onSuccess: async () => { onSuccessCalls += 1 } }),
    (error: unknown) => error instanceof TypeError)
    assert.equal(latch.outcomeUnknown, true)
    assert.equal(onSuccessCalls, 0)
    const latch2 = new MutationLatch()
    await assert.rejects(dispatchBusyMutation({
      latch: latch2, id: "x", ui: fakeDashboardUi(),
      action: () => make(), isOutcomeUnknown: () => false,
      onSuccess: async () => { onSuccessCalls += 1 },
    }), (error: unknown) => error instanceof TypeError)
    assert.equal(latch2.outcomeUnknown, true)
    assert.equal(onSuccessCalls, 0)
  }
  // Control: ordinary nested thenable still resolves definitely.
  const latch3 = new MutationLatch()
  const nested = { then: (resolve: (v: unknown) => void) =>
    resolve({ then: (r2: (v: unknown) => void) => r2("ok") }) }
  assert.deepEqual(await dispatchWithLatch(latch3,
    () => nested as Promise<string>, () => false),
  { dispatched: true, value: "ok" })
})

test("#62 P2: hung action deadline settles unknown, late completion inert", async () => {
  for (const seam of ["latch", "busy"] as const) {
    const latch = new MutationLatch()
    let release!: (v: string) => void
    let onSuccessCalls = 0
    const action = () => new Promise<string>((resolve) => { release = resolve })
    const pending = seam === "latch"
      ? dispatchWithLatch(latch, action, () => false,
          { actionTimeoutMs: 15, onSuccess: async () => { onSuccessCalls += 1 } })
      : dispatchBusyMutation({ latch, id: "x", ui: fakeDashboardUi(), action,
          isOutcomeUnknown: () => false, actionTimeoutMs: 15,
          onSuccess: async () => { onSuccessCalls += 1 } })
    await assert.rejects(pending,
      (error: unknown) => error instanceof MutationActionTimeoutError)
    assert.equal(latch.outcomeUnknown, true, seam)
    // Blind retry refused while unreconciled.
    assert.deepEqual(await dispatchWithLatch(latch, async () => "retry", () => false),
      { dispatched: false, reason: "outcome-unknown" })
    // Late completion runs no onSuccess and clears nothing.
    release("late")
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(onSuccessCalls, 0, seam)
    assert.equal(latch.outcomeUnknown, true, seam)
    assert.equal(await reconcileAfterRefresh(latch, async () => true), true)
  }
})

test("#62 P2: principal-switch cannot reconcile another principal's hold", async () => {
  const latch = new MutationLatch()
  const intent = { kind: "approval-decision", id: 7, expectedStatuses: ["approved"] }
  await assert.rejects(dispatchBusyMutation({
    latch, id: 7, ui: fakeDashboardUi(), intent, principalId: "user-a",
    action: async () => { throw Object.assign(new Error("gw"), { status: 503 }) },
    isOutcomeUnknown: () => true,
  }))
  assert.equal(latch.outcomeUnknown, true)
  assert.equal(pendingMutationPrincipalId(latch), "user-a")
  let refreshRan = 0
  const evidence = async () => {
    refreshRan += 1
    return { kind: intent.kind, id: 7, status: "approved", observed: true, refreshed: true }
  }
  // Different principal, and absent principal: refused, refresh not run.
  assert.deepEqual(await reconcileWithEvidenceDetailed(latch, intent, evidence,
    { principalId: "user-b" }),
  { reconciled: false, reason: "principal-mismatch", refreshRan: false })
  assert.deepEqual(await reconcileWithEvidenceDetailed(latch, intent, evidence),
  { reconciled: false, reason: "principal-mismatch", refreshRan: false })
  assert.equal(refreshRan, 0)
  assert.equal(latch.outcomeUnknown, true)
  // Same principal reconciles on exact evidence.
  assert.deepEqual(await reconcileWithEvidenceDetailed(latch, intent, evidence,
    { principalId: "user-a" }),
  { reconciled: true, reason: "reconciled", refreshRan: true })
  assert.equal(pendingMutationPrincipalId(latch), null)
})

test("#62 zombie: late callbacks cannot settle/dispatch over a newer epoch", async () => {
  const latch = new MutationLatch()
  const generations: number[] = []
  const unsubscribe = subscribeMutationLatch(latch, (snapshot) => {
    generations.push(snapshot.generation)
    // Reentrant dispatch from inside notification is refused.
    void dispatchWithLatch(latch, async () => "zombie", () => false)
      .then((r) => assert.equal(r.dispatched, false))
  })
  assert.deepEqual(await dispatchWithLatch(latch, async () => "one", () => false),
    { dispatched: true, value: "one" })
  assert.deepEqual(await dispatchWithLatch(latch, async () => "two", () => false),
    { dispatched: true, value: "two" })
  await new Promise((resolve) => setTimeout(resolve, 10))
  // Snapshot generations strictly monotonic: no stale replay.
  for (let i = 1; i < generations.length; i += 1) {
    assert.ok(generations[i] > generations[i - 1])
  }
  assert.equal(latch.blocked, false)
  unsubscribe()
})

test("F1: dispatch without principalId is definite not-sent on both seams", async () => {
  let calls = 0
  const latch = new MutationLatch()
  await assert.rejects(
    dispatchWithLatchRaw(latch, async () => { calls += 1 }, () => true, {} as any),
    MutationDispatchSetupError)
  await assert.rejects(
    dispatchBusyMutationRaw({ latch, id: "x", action: async () => { calls += 1 },
      isOutcomeUnknown: () => true } as any),
    MutationDispatchSetupError)
  assert.equal(calls, 0)
  assert.equal(mutationLatchSnapshot(latch).blocked, false)
})
