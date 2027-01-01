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
 *   mutations are refused until `reconcile()` is called explicitly
 *   after the operator has refreshed/reconciled persisted state.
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
