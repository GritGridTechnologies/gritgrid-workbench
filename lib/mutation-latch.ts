/**
 * Dispatch latch for browser mutations (Astra R225 P2, gritgrid-ai
 * Issue #70 comment 8280768940): the ai-workforce `runMutation` had
 * no in-flight or outcome-unknown guard, so a double-click
 * dispatched twice and controls stayed enabled after an ambiguous
 * failure — copy-only protection against a blind retry that can
 * duplicate a persisted mutation (task, approval decision, memory
 * write, CEO objective).
 *
 * Semantics, deliberately small and synchronous so a second click in
 * the same tick is already blocked (React state alone is not):
 * - `tryAcquire()` succeeds only when nothing is in flight and no
 *   outcome-unknown latch is held; the caller must then settle with
 *   exactly one of `settleDefinite()` / `settleOutcomeUnknown()`.
 * - A definite outcome (success or a definite/pre-forward failure)
 *   releases the latch: the next mutation may dispatch.
 * - An outcome-unknown outcome keeps the latch held: further
 *   mutations are refused until `reconcileAfterRefresh()` clears it after a
 *   successful persisted-state refresh (never on Refresh click).
 *   Automatic background refresh must never call `reconcile()`.
 */
export class MutationLatch {
  private inFlightState = false
  private outcomeUnknownState = false

  /** True while a mutation is dispatched and not yet settled. */
  get inFlight(): boolean {
    return this.inFlightState
  }

  /** True after an ambiguous outcome until explicit reconcile. */
  get outcomeUnknown(): boolean {
    return this.outcomeUnknownState
  }

  /** True when a new mutation must not dispatch right now. */
  get blocked(): boolean {
    return this.inFlightState || this.outcomeUnknownState
  }

  tryAcquire(): boolean {
    if (this.blocked) return false
    this.inFlightState = true
    return true
  }

  /** Success or definite failure: dispatch may resume. */
  settleDefinite(): void {
    this.inFlightState = false
  }

  /** Ambiguous failure: hold until explicit reconcile. */
  settleOutcomeUnknown(): void {
    this.inFlightState = false
    this.outcomeUnknownState = true
  }

  /**
   * Operator reconciled persisted state (e.g. explicit Refresh
   * after checking Tasks/Approvals): clear the outcome-unknown
   * latch. A no-op while a mutation is in flight, so a refresh
   * racing a dispatch can never unlock a second dispatch.
   */
  reconcile(): void {
    if (!this.inFlightState) this.outcomeUnknownState = false
  }
}

/**
 * Reconcile only after a successful persisted-state refresh
 * (gritgrid-workbench #54 GPT/Astra P2): the latch stays held while
 * the refresh runs — concurrent dispatch is still refused — and a
 * failed/partial refresh (resolves false, or throws) leaves it held.
 * Clearing on Refresh click, before evidence, re-opens blind
 * resubmit of a possibly-persisted mutation.
 */
export async function reconcileAfterRefresh(
  latch: MutationLatch,
  refresh: () => Promise<boolean>,
): Promise<boolean> {
  if (latch.inFlight) return false
  if (!latch.outcomeUnknown) {
    // Nothing to reconcile; still run the operator refresh.
    try { return await refresh() } catch { return false }
  }
  let ok = false
  try { ok = await refresh() } catch { ok = false }
  if (ok) latch.reconcile()
  return ok && !latch.outcomeUnknown
}

export type LatchDispatchResult<T> =
  | { dispatched: true; value: T }
  | { dispatched: false; reason: "in-flight" | "outcome-unknown" }

/**
 * Dispatch `action` at most once per latch acquisition. A second
 * call while in flight, or after an outcome-unknown settle, never
 * invokes `action` (dispatch-count pinned in tests). Errors whose
 * outcome cannot be proven definite settle outcome-unknown: the
 * caller classifies via `isOutcomeUnknown`, and any unclassified
 * throw must be treated as unknown by that classifier.
 */
/**
 * Classify a dispatch error fail-closed (gritgrid-workbench #56
 * GPT/Astra P2): a classifier that throws, or returns anything
 * other than an explicit `false`, settles outcome-unknown — never
 * wedged in-flight and never released as definite on a guess.
 */
function outcomeIsUnknown(
  isOutcomeUnknown: (error: unknown) => boolean,
  error: unknown,
): boolean {
  try {
    return isOutcomeUnknown(error) !== false
  } catch {
    return true
  }
}

export async function dispatchWithLatch<T>(
  latch: MutationLatch,
  action: () => Promise<T>,
  isOutcomeUnknown: (error: unknown) => boolean,
): Promise<LatchDispatchResult<T>> {
  if (!latch.tryAcquire()) {
    return { dispatched: false, reason: latch.outcomeUnknown ? "outcome-unknown" : "in-flight" }
  }
  try {
    const value = await action()
    latch.settleDefinite()
    return { dispatched: true, value }
  } catch (error) {
    if (outcomeIsUnknown(isOutcomeUnknown, error)) latch.settleOutcomeUnknown()
    else latch.settleDefinite()
    throw error
  }
}

/** UI state a busy mutation drives: which control is busy, and
 * whether every mutation control is blocked. */
export interface BusyMutationUi<Id> {
  setBusyId: (id: Id | null) => void
  syncMutationBlocked: (blocked: boolean) => void
}

/**
 * The mutation itself succeeded definitely, but its `onSuccess`
 * handler (dashboard success refresh) threw. Distinct from an
 * action failure so callers never mistake it for a failed or
 * ambiguous mutation and blindly resubmit; the latch settles
 * definite, and `value` carries the successful result.
 */
export class BusyMutationOnSuccessError<T> extends Error {
  readonly value: T
  readonly handlerError: unknown
  constructor(value: T, handlerError: unknown) {
    super("Mutation succeeded, but its success handler failed.")
    this.name = "BusyMutationOnSuccessError"
    this.value = value
    this.handlerError = handlerError
  }
}

/**
 * Dashboard dispatch seam (gritgrid-workbench #55 GPT P2, #56
 * Astra/GPT P2s): the mutation-blocked UI state must synchronise
 * immediately on dispatch, not only in `finally`, so cross-controls
 * visually disable while the first request is in flight — the
 * synchronous latch already refused a second dispatch, but the
 * other controls still looked enabled.
 *
 * Order, all synchronous up to invoking `action`: acquire the
 * latch (refused dispatch touches no busy state, so it can never
 * clear another mutation's busy marker, and best-effort re-syncs
 * blocked from the latch), set busy, sync blocked=true, then
 * invoke `action`. Post-acquire UI setup is inside the protected
 * scope: if it throws, the action was definitely not sent, the
 * latch settles definite (recoverable, not wedged in-flight),
 * busy clears best-effort, and the setup error propagates.
 *
 * The latch and blocked UI state are held through `onSuccess`
 * (the dashboard success refresh): settling definite before the
 * refresh let a second mutation dispatch mid-refresh, whose busy
 * marker the first operation's cleanup could then clear. Only
 * after `onSuccess` completes does the latch settle definite; an
 * `onSuccess` throw settles definite too (the mutation already
 * succeeded) and propagates as `BusyMutationOnSuccessError`.
 * A definite action failure settles definite; an ambiguous one
 * settles outcome-unknown and stays blocked until
 * `reconcileAfterRefresh` authoritatively succeeds — a classifier
 * throw fails closed as outcome-unknown, never wedged.
 *
 * Cleanup UI syncs are best-effort and never mask the dispatch
 * outcome: a throwing `setBusyId(null)` / blocked re-sync in
 * cleanup must not turn a definite success into an apparent
 * failure (inviting a duplicate resubmit) or replace the action
 * error. The latch is authoritative; the next dispatch or refusal
 * re-syncs the UI from it.
 */
export async function dispatchBusyMutation<T, Id>(options: {
  latch: MutationLatch
  id: Id
  ui: BusyMutationUi<Id>
  action: () => Promise<T>
  isOutcomeUnknown: (error: unknown) => boolean
  onSuccess?: (value: T) => Promise<void> | void
}): Promise<LatchDispatchResult<T>> {
  const { latch, id, ui, action, isOutcomeUnknown, onSuccess } = options
  if (!latch.tryAcquire()) {
    try { ui.syncMutationBlocked(latch.blocked) } catch { /* refused regardless; latch authoritative */ }
    return { dispatched: false, reason: latch.outcomeUnknown ? "outcome-unknown" : "in-flight" }
  }
  try {
    try {
      ui.setBusyId(id)
      ui.syncMutationBlocked(latch.blocked)
    } catch (setupError) {
      // Definitely not sent: release the latch so a retry can
      // dispatch once the UI fault clears.
      latch.settleDefinite()
      throw setupError
    }
    let value: T
    try {
      value = await action()
    } catch (error) {
      if (outcomeIsUnknown(isOutcomeUnknown, error)) latch.settleOutcomeUnknown()
      else latch.settleDefinite()
      throw error
    }
    // Hold latch + blocked through the success refresh; settle
    // definite only once it completes (or throws — the mutation
    // itself already succeeded definitely either way).
    if (onSuccess) {
      try {
        await onSuccess(value)
      } catch (handlerError) {
        latch.settleDefinite()
        throw new BusyMutationOnSuccessError(value, handlerError)
      }
    }
    latch.settleDefinite()
    return { dispatched: true, value }
  } finally {
    try { ui.setBusyId(null) } catch { /* best-effort; must not mask outcome */ }
    try { ui.syncMutationBlocked(latch.blocked) } catch { /* best-effort; latch authoritative */ }
  }
}
