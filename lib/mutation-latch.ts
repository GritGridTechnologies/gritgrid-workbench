/**
 * Dispatch latch for browser mutations (Astra R225 P2, gritgrid-ai
 * Issue #70 comment 8280768940; hardened in gritgrid-workbench
 * #55-#57 successors): no in-flight or outcome-unknown guard meant a
 * double-click dispatched twice and controls stayed enabled after an
 * ambiguous failure — copy-only protection against a blind retry that
 * can duplicate a persisted mutation (task, approval decision, memory
 * write, CEO objective).
 *
 * Semantics, deliberately small and synchronous so a second click in
 * the same tick is already blocked (React state alone is not):
 * - `acquire()` succeeds only when nothing is in flight and no
 *   outcome-unknown latch is held. It returns an opaque ownership
 *   token; only that exact token can settle the acquisition
 *   (`settleDefinite(token)` / `settleOutcomeUnknown(token)`).
 *   Tokenless, forged, stale or foreign settle calls are no-ops, so
 *   a callback that merely reaches the latch (action, classifier,
 *   UI sync, success handler) cannot release a live dispatch or
 *   erase a post-forward unknown outcome. There is deliberately no
 *   public `reconcile()`: clearing an unknown outcome requires the
 *   generation-bound refresh evidence in `reconcileAfterRefresh`.
 * - A definite outcome (success or a definite/pre-forward failure)
 *   releases the latch: the next mutation may dispatch.
 * - An outcome-unknown outcome keeps the latch held: further
 *   mutations are refused until `reconcileAfterRefresh()` clears it
 *   after a successful persisted-state refresh (never on Refresh
 *   click). Automatic background refresh must never reconcile.
 * - Every transition bumps a generation counter. Reconciliation is
 *   bound to the generation captured when its refresh started, so a
 *   stale refresh can never clear a newer unknown outcome it never
 *   examined, and its return value is derived from latch state at
 *   return, never the refresh result verbatim.
 *
 * State lives in a module-private WeakMap keyed by the latch
 * instance, and the dispatch seams operate on that state directly:
 * a frozen latch still works, and subclass overrides of the public
 * methods/getters cannot fake or release a dispatch through a seam.
 * Surfaces that mutate the same backend must share one latch via
 * `sharedMutationLatch(scope)` so remounts and sibling component
 * instances cannot dispatch the same intent concurrently; each
 * surface should initialise its blocked UI state from
 * `mutationLatchSnapshot(latch)` and subscribe via
 * `subscribeMutationLatch` so sibling surfaces sharing a latch
 * visually update blocked/busy synchronously on every transition
 * (acquire/settle/reconcile) without waiting for interaction.
 *
 * Operation-specific reconcile (GPT priority on #58): a dispatch may
 * record a `MutationIntent` (kind + identifying id + expected
 * status set). An outcome-unknown settle retains that intent as the
 * latch's pending intent, and `reconcileWithEvidenceDetailed` only
 * clears when refreshed persisted-state evidence positively matches
 * that exact operation (exact kind/id, observed record, status in
 * the expected set, refresh itself exactly successful). A generic
 * successful refresh is necessary but never sufficient on that
 * path; wrong-id/missing/pending/opposite/malformed evidence fails
 * closed. The legacy generic `reconcileAfterRefresh*` remains only
 * for surfaces whose operation has no identifying id to evidence
 * yet (explicit residual — see PR body); surfaces with a recorded
 * id-bearing pending intent must not use it.
 */

export interface MutationLatchToken {
  readonly generation: number
}

export type MutationLatchPhase = "idle" | "in-flight" | "outcome-unknown"
type LatchPhase = MutationLatchPhase

/**
 * Identifying descriptor of one dispatched operation, recorded by
 * the dispatch seams and retained while its outcome is unknown so
 * reconciliation can demand evidence for this exact operation.
 * `id` is compared strictly (type-sensitive: `"7"` never matches
 * `7`); `expectedStatuses`, when present, is the closed set of
 * persisted statuses consistent with the operation having been
 * reflected (e.g. `["approved"]`, `["cancelled"]`).
 */
export interface MutationIntent {
  kind: string
  id?: string | number
  expectedStatuses?: readonly string[]
}

/**
 * Persisted-state evidence for one operation, produced by a surface
 * after refreshing: the exact record was `observed` in the
 * refreshed state, the refresh itself succeeded (`refreshed`), and
 * the record's `status` is consistent with the intent. Both flags
 * must be exactly `true`; truthy stand-ins never clear a latch.
 */
export interface MutationEvidence {
  kind: string
  id?: string | number
  status?: string
  observed: boolean
  refreshed: boolean
}

/** Immutable point-in-time latch state delivered to subscribers. */
export interface MutationLatchSnapshot {
  phase: MutationLatchPhase
  blocked: boolean
  inFlight: boolean
  outcomeUnknown: boolean
  generation: number
}

export type MutationLatchListener = (snapshot: MutationLatchSnapshot) => void

interface LatchState {
  phase: LatchPhase
  generation: number
  activeToken: MutationLatchToken | null
  /** Intent of the in-flight dispatch, if the seam recorded one. */
  activeIntent: MutationIntent | null
  /** Intent retained by an outcome-unknown settle until reconcile. */
  pendingIntent: MutationIntent | null
  listeners: Set<MutationLatchListener>
  /** >0 while listeners are being notified; dispatch from inside a
   * listener is refused so notification cannot nest a dispatch. */
  notifyDepth: number
  /** >0 while a dispatch seam (setup/action/classifier/onSuccess/
   * cleanup/refusal sync) is executing for this latch. */
  seamDepth: number
}

function snapshotOf(state: LatchState): MutationLatchSnapshot {
  return Object.freeze({
    phase: state.phase,
    blocked: state.phase !== "idle",
    inFlight: state.phase === "in-flight",
    outcomeUnknown: state.phase === "outcome-unknown",
    generation: state.generation,
  })
}

/**
 * Notify subscribers synchronously of a transition. A throwing or
 * async-rejecting listener is isolated: it cannot break the
 * transition, mask the dispatch outcome, or starve other
 * listeners. Listeners added during notification are not called
 * for this transition (their subscribe-time snapshot already
 * reflects it); listeners removed before their turn are skipped.
 */
function notifyListeners(state: LatchState): void {
  if (state.listeners.size === 0) return
  const snapshot = snapshotOf(state)
  state.notifyDepth += 1
  try {
    for (const listener of [...state.listeners]) {
      if (!state.listeners.has(listener)) continue
      try {
        const result: unknown = listener(snapshot)
        if (isThenable(result)) observeRejection(result)
      } catch {
        /* a faulty listener must not break dispatch/settle */
      }
    }
  } finally {
    state.notifyDepth -= 1
  }
}

/** Validate and snapshot an intent once; null when absent. Throws
 * TypeError on a malformed descriptor (callers wrap as setup). */
function normalizeIntent(intent: unknown): MutationIntent | null {
  if (intent === undefined || intent === null) return null
  if (typeof intent !== "object" || Array.isArray(intent)) {
    throw new TypeError("Mutation intent must be an object.")
  }
  const record = intent as Record<string, unknown>
  const kind = record.kind
  const id = record.id
  const expected = record.expectedStatuses
  if (typeof kind !== "string" || kind.trim() === "" || kind.length > 128) {
    throw new TypeError("Mutation intent kind must be a non-empty string.")
  }
  if (id !== undefined &&
      !((typeof id === "string" && id.trim() !== "" && id.length <= 256) ||
        (typeof id === "number" && Number.isFinite(id)))) {
    throw new TypeError("Mutation intent id must be a non-empty string or finite number.")
  }
  let expectedStatuses: readonly string[] | undefined
  if (expected !== undefined) {
    if (!Array.isArray(expected) || expected.length === 0 || expected.length > 32 ||
        expected.some((v) => typeof v !== "string" || v.trim() === "" || v.length > 64)) {
      throw new TypeError("Mutation intent expectedStatuses must be a non-empty string array.")
    }
    expectedStatuses = Object.freeze([...new Set(expected as string[])])
  }
  return Object.freeze({
    kind,
    ...(id !== undefined ? { id: id as string | number } : {}),
    ...(expectedStatuses !== undefined ? { expectedStatuses } : {}),
  })
}

function intentsEqual(a: MutationIntent, b: MutationIntent): boolean {
  if (a.kind !== b.kind || a.id !== b.id) return false
  const ae = a.expectedStatuses
  const be = b.expectedStatuses
  if (ae === undefined || be === undefined) return ae === be
  return ae.length === be.length && ae.every((v) => be.includes(v))
}

const latchStates = new WeakMap<MutationLatch, LatchState>()

function stateOf(latch: MutationLatch): LatchState {
  const state =
    latch !== null && (typeof latch === "object" || typeof latch === "function")
      ? latchStates.get(latch)
      : undefined
  if (!state) {
    throw new TypeError("Expected a MutationLatch created by this module.")
  }
  return state
}

function tryStateOf(latch: unknown): LatchState | null {
  if (latch === null || (typeof latch !== "object" && typeof latch !== "function")) {
    return null
  }
  return latchStates.get(latch as MutationLatch) ?? null
}

function acquireInternal(
  state: LatchState,
  intent: MutationIntent | null = null,
): MutationLatchToken | null {
  // Refused while held, and reentrantly from inside a dispatch seam
  // (cleanup/refusal sync) or a listener notification: a nested
  // dispatch there would clobber the outer operation's busy UI and
  // resume ordering. The caller may dispatch once the seam returns.
  if (state.phase !== "idle" || state.seamDepth > 0 || state.notifyDepth > 0) {
    return null
  }
  state.phase = "in-flight"
  state.generation += 1
  const token: MutationLatchToken = Object.freeze({ generation: state.generation })
  state.activeToken = token
  state.activeIntent = intent
  notifyListeners(state)
  return token
}

function refusalReason(state: LatchState): "in-flight" | "outcome-unknown" | "dispatch-active" {
  if (state.phase === "outcome-unknown") return "outcome-unknown"
  if (state.phase === "in-flight") return "in-flight"
  return "dispatch-active"
}

function settleInternal(
  state: LatchState,
  token: unknown,
  outcome: "definite" | "outcome-unknown",
): boolean {
  if (state.phase !== "in-flight" || token === null || token !== state.activeToken) {
    return false
  }
  state.activeToken = null
  state.phase = outcome === "definite" ? "idle" : "outcome-unknown"
  state.pendingIntent = outcome === "outcome-unknown" ? state.activeIntent : null
  state.activeIntent = null
  state.generation += 1
  notifyListeners(state)
  return true
}

export class MutationLatch {
  constructor() {
    latchStates.set(this, {
      phase: "idle",
      generation: 0,
      activeToken: null,
      activeIntent: null,
      pendingIntent: null,
      listeners: new Set(),
      notifyDepth: 0,
      seamDepth: 0,
    })
  }

  /** True while a mutation is dispatched and not yet settled. */
  get inFlight(): boolean {
    return stateOf(this).phase === "in-flight"
  }

  /** True after an ambiguous outcome until explicit reconcile. */
  get outcomeUnknown(): boolean {
    return stateOf(this).phase === "outcome-unknown"
  }

  /** True when a new mutation must not dispatch right now. */
  get blocked(): boolean {
    return stateOf(this).phase !== "idle"
  }

  /** Monotonic transition counter; reconcile evidence binds to it. */
  get generation(): number {
    return stateOf(this).generation
  }

  /**
   * Acquire the latch, returning the ownership token that alone can
   * settle this acquisition, or null when dispatch is refused.
   */
  acquire(): MutationLatchToken | null {
    return acquireInternal(stateOf(this))
  }

  /**
   * Backwards-compatible alias for `acquire()`: returns the token
   * (truthy) or null (falsy) instead of the former boolean. Callers
   * must keep the token to settle; tokenless settle is a no-op.
   */
  tryAcquire(): MutationLatchToken | null {
    return acquireInternal(stateOf(this))
  }

  /** Success or definite failure, by the acquiring owner only. */
  settleDefinite(token?: unknown): boolean {
    return settleInternal(stateOf(this), token, "definite")
  }

  /** Ambiguous failure, by the acquiring owner only: hold until
   * explicit reconcile. */
  settleOutcomeUnknown(token?: unknown): boolean {
    return settleInternal(stateOf(this), token, "outcome-unknown")
  }

  /** Subscribe to synchronous transition snapshots; see
   * `subscribeMutationLatch`. Returns an idempotent unsubscribe. */
  subscribe(listener: MutationLatchListener): () => void {
    return subscribeInternal(stateOf(this), listener)
  }

  /** Immutable snapshot of the private latch state. */
  snapshot(): MutationLatchSnapshot {
    return snapshotOf(stateOf(this))
  }
}

function subscribeInternal(
  state: LatchState,
  listener: MutationLatchListener,
): () => void {
  if (typeof listener !== "function") {
    throw new TypeError("Mutation latch listener must be a function.")
  }
  state.listeners.add(listener)
  // Deliver the current snapshot synchronously so a surface that
  // mounts/subscribes after a transition (or between render and
  // effect) renders the held state immediately, with no gap.
  state.notifyDepth += 1
  try {
    const result: unknown = listener(snapshotOf(state))
    if (isThenable(result)) observeRejection(result)
  } catch {
    /* isolated like transition notification */
  } finally {
    state.notifyDepth -= 1
  }
  let active = true
  return () => {
    if (!active) return
    active = false
    state.listeners.delete(listener)
  }
}

/**
 * Subscribe a surface to a shared latch's transitions through the
 * private state (subclass overrides cannot fake or swallow it).
 * The listener is called synchronously with the current snapshot
 * on subscribe and on every acquire/settle/reconcile transition,
 * so sibling surfaces update blocked/busy immediately. Call the
 * returned unsubscribe on unmount; no listener is retained after.
 */
export function subscribeMutationLatch(
  latch: MutationLatch,
  listener: MutationLatchListener,
): () => void {
  const state = tryStateOf(latch)
  if (!state) throw new TypeError("Expected a MutationLatch created by this module.")
  return subscribeInternal(state, listener)
}

/** Snapshot via private state, for surfaces that must not trust a
 * possibly-overridden public getter. */
export function mutationLatchSnapshot(latch: MutationLatch): MutationLatchSnapshot {
  const state = tryStateOf(latch)
  if (!state) throw new TypeError("Expected a MutationLatch created by this module.")
  return snapshotOf(state)
}

/**
 * The intent retained by an outcome-unknown settle, or null when
 * the held operation recorded no intent (or nothing is held).
 * Surfaces use it to choose evidence reconcile over the generic
 * refresh path and to build the exact evidence lookup.
 */
export function pendingMutationIntent(latch: MutationLatch): MutationIntent | null {
  const state = tryStateOf(latch)
  if (!state) throw new TypeError("Expected a MutationLatch created by this module.")
  return state.phase === "outcome-unknown" ? state.pendingIntent : null
}

const sharedLatches = new Map<string, MutationLatch>()

/**
 * The process-wide latch for a mutation scope (e.g. one backend).
 * Every surface dispatching that scope's mutations — including
 * remounted or sibling component instances — must use the same
 * scope so they share in-flight/outcome-unknown state instead of
 * each holding a private latch that admits concurrent duplicates.
 */
export function sharedMutationLatch(scope: string): MutationLatch {
  if (typeof scope !== "string" || scope.trim() === "" || scope.length > 128) {
    throw new TypeError("sharedMutationLatch scope must be a non-empty string of at most 128 characters.")
  }
  let latch = sharedLatches.get(scope)
  if (!latch) {
    latch = new MutationLatch()
    sharedLatches.set(scope, latch)
  }
  return latch
}

/**
 * The mutation was definitely not sent because dispatch setup
 * failed validation or a synchronous UI sync threw / returned a
 * promise. Distinct from an action failure so callers can truthfully
 * say "not sent, try again" instead of implying a backend outcome.
 */
export class MutationDispatchSetupError extends Error {
  readonly dispatched = false as const
  readonly cause: unknown
  constructor(cause: unknown) {
    super(
      `Mutation was not sent: dispatch setup failed${
        cause instanceof Error ? ` (${cause.message})` : ""
      }.`,
    )
    this.name = "MutationDispatchSetupError"
    this.cause = cause
  }
}

/** Alias matching the busy-seam naming. */
export const BusyMutationSetupError = MutationDispatchSetupError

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
 * The mutation succeeded definitely, but its `onSuccess` refresh
 * did not settle within the deadline. The latch settles definite
 * (the mutation outcome is known) instead of wedging in-flight
 * forever behind a hung refresh; the late handler completion is
 * generation-gated by construction — it runs no latch or UI cleanup
 * of its own, so it cannot clobber a newer operation — and its
 * late rejection is observed, never unhandled.
 */
export class BusyMutationOnSuccessTimeoutError<T> extends BusyMutationOnSuccessError<T> {
  readonly timeoutMs: number
  constructor(value: T, timeoutMs: number) {
    super(
      value,
      new Error(`Success handler did not settle within ${timeoutMs}ms.`),
    )
    this.name = "BusyMutationOnSuccessTimeoutError"
    this.timeoutMs = timeoutMs
  }
}

/**
 * Default bound on the success-refresh window the latch is held
 * through. Long enough for a persisted-state fan-out refresh, short
 * enough that a hung refresh cannot wedge every mutation control
 * indefinitely; callers may pass a stricter/looser finite bound.
 */
export const DEFAULT_ON_SUCCESS_TIMEOUT_MS = 30_000

const MAX_TIMEOUT_MS = 2_147_483_647

function timeoutMsValid(timeoutMs: unknown): timeoutMs is number {
  return (
    typeof timeoutMs === "number" &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0 &&
    timeoutMs <= MAX_TIMEOUT_MS
  )
}

function isThenable(value: unknown): boolean {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return false
  }
  return typeof (value as { then?: unknown }).then === "function"
}

/** Attach a rejection handler so a late/async fault we deliberately
 * do not await can never surface as an unhandled rejection. */
function observeRejection(value: unknown, onRejected?: (error: unknown) => void): void {
  if (!isThenable(value)) return
  try {
    ;(value as PromiseLike<unknown>).then(
      () => {},
      (error: unknown) => {
        try { onRejected?.(error) } catch { /* signalling must not throw */ }
      },
    )
  } catch {
    /* a hostile thenable must not break the seam */
  }
}

type DeadlineOutcome<T> =
  | { timedOut: true }
  | { timedOut: false; value: T }

/**
 * Race a handler against a deadline. A late settlement after the
 * deadline is inert for the caller (the race has already resolved)
 * and its rejection is observed.
 */
async function raceDeadline<T>(
  start: () => Promise<T> | T,
  timeoutMs: number,
): Promise<DeadlineOutcome<T>> {
  const handlerPromise = (async () => start())()
  observeRejection(handlerPromise)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      handlerPromise.then((value): DeadlineOutcome<T> => ({ timedOut: false, value })),
      new Promise<DeadlineOutcome<T>>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs)
        const maybeTimer = timer as unknown as { unref?: unknown }
        if (typeof maybeTimer.unref === "function") {
          ;(maybeTimer.unref as () => void).call(timer)
        }
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export type ReconcileResult =
  | { reconciled: true; reason: "reconciled" | "already-clear"; refreshRan: true }
  | {
      reconciled: false
      reason:
        | "in-flight"
        | "dispatch-active"
        | "refresh-failed"
        | "refresh-timeout"
        | "stale-generation"
        | "still-blocked"
        | "evidence-mismatch"
        | "evidence-malformed"
      refreshRan: boolean
    }

/**
 * Validate refreshed evidence against the exact intent. Returns
 * null only on a positive exact match; every other shape fails
 * closed. `evidence-mismatch`: well-formed evidence for a
 * different/missing/pending/opposite operation. `evidence-
 * malformed`: the evidence object itself cannot be trusted
 * (non-object, wrong-typed fields, truthy non-`true` flags, a
 * throwing getter). An intent without an identifying id can never
 * be positively evidenced and always mismatches.
 */
function evidenceFault(
  intent: MutationIntent,
  evidence: unknown,
): "evidence-mismatch" | "evidence-malformed" | null {
  if (intent.id === undefined) return "evidence-mismatch"
  if (evidence === null || typeof evidence !== "object" || Array.isArray(evidence)) {
    return "evidence-malformed"
  }
  let kind: unknown, id: unknown, status: unknown, observed: unknown, refreshed: unknown
  try {
    const record = evidence as Record<string, unknown>
    kind = record.kind
    id = record.id
    status = record.status
    observed = record.observed
    refreshed = record.refreshed
  } catch {
    return "evidence-malformed"
  }
  if (typeof kind !== "string" || kind === "") return "evidence-malformed"
  if (observed !== true && observed !== false) return "evidence-malformed"
  if (refreshed !== true && refreshed !== false) return "evidence-malformed"
  if (status !== undefined && (typeof status !== "string" || status === "")) {
    return "evidence-malformed"
  }
  if (kind !== intent.kind) return "evidence-mismatch"
  // Strict, type-sensitive identity: "7" is not approval 7.
  if (id !== intent.id) return "evidence-mismatch"
  if (refreshed !== true) return "evidence-mismatch"
  if (observed !== true) return "evidence-mismatch"
  if (intent.expectedStatuses !== undefined) {
    if (typeof status !== "string" || !intent.expectedStatuses.includes(status)) {
      return "evidence-mismatch"
    }
  }
  return null
}

/**
 * Reconcile only after a successful persisted-state refresh
 * (gritgrid-workbench #54/#57 GPT/Astra P2s):
 * - While a mutation is in flight, or a dispatch seam is executing
 *   (so a UI/action/classifier callback cannot reconcile its own
 *   operation away), the operator refresh is NOT run and the typed
 *   result says so (`refreshRan: false`) instead of silently
 *   returning false.
 * - Refresh evidence must be exactly `true`: truthy non-`true`
 *   values (`"false"`, `1`, `new Boolean(false)`) never clear an
 *   unknown outcome, and the return value is a strict boolean
 *   derived from latch state at return.
 * - Evidence is bound to the latch generation captured when the
 *   refresh started: if the latch was reconciled, re-acquired and
 *   settled outcome-unknown again while this refresh awaited, the
 *   stale refresh cannot clear the newer unknown it never examined.
 *   An idle-branch refresh likewise returns false if a new unknown
 *   (or any newer generation) arose during it.
 * - With `timeoutMs`, a hung refresh returns `refresh-timeout`,
 *   the latch stays held, and the late refresh result clears
 *   nothing. Without it the refresh is awaited as before.
 */
async function reconcileCore(
  latch: MutationLatch,
  fetchEvidence: () => Promise<unknown>,
  options: { timeoutMs?: number } | undefined,
  intent: MutationIntent | null,
): Promise<ReconcileResult> {
  const state = tryStateOf(latch)
  if (!state) throw new TypeError("Expected a MutationLatch created by this module.")
  if (typeof fetchEvidence !== "function") {
    throw new TypeError("reconcileAfterRefresh refresh must be a function.")
  }
  const timeoutMs = options?.timeoutMs
  if (timeoutMs !== undefined && !timeoutMsValid(timeoutMs)) {
    throw new TypeError("reconcileAfterRefresh timeoutMs must be a finite positive number.")
  }
  if (state.seamDepth > 0 || state.notifyDepth > 0) {
    return { reconciled: false, reason: "dispatch-active", refreshRan: false }
  }
  if (state.phase === "in-flight") {
    return { reconciled: false, reason: "in-flight", refreshRan: false }
  }
  if (intent !== null) {
    // Evidence must answer for the operation actually held: a
    // caller-supplied intent that differs from the recorded
    // pending intent, or one with no identifying id, cannot clear
    // it — and the refresh is not run under a false premise.
    if (intent.id === undefined) {
      return { reconciled: false, reason: "evidence-mismatch", refreshRan: false }
    }
    if (state.phase === "outcome-unknown" && state.pendingIntent !== null &&
        !intentsEqual(state.pendingIntent, intent)) {
      return { reconciled: false, reason: "evidence-mismatch", refreshRan: false }
    }
  }
  const capturedGeneration = state.generation
  const wasOutcomeUnknown = state.phase === "outcome-unknown"
  let evidence: unknown
  try {
    if (timeoutMs === undefined) {
      evidence = await fetchEvidence()
    } else {
      const outcome = await raceDeadline(fetchEvidence, timeoutMs)
      if (outcome.timedOut) {
        return { reconciled: false, reason: "refresh-timeout", refreshRan: true }
      }
      evidence = outcome.value
    }
  } catch {
    return { reconciled: false, reason: "refresh-failed", refreshRan: true }
  }
  if (intent === null) {
    if (evidence !== true) {
      return { reconciled: false, reason: "refresh-failed", refreshRan: true }
    }
  } else {
    const fault = evidenceFault(intent, evidence)
    if (fault !== null) {
      return { reconciled: false, reason: fault, refreshRan: true }
    }
  }
  if (wasOutcomeUnknown) {
    if (state.phase === "outcome-unknown" && state.generation === capturedGeneration) {
      state.phase = "idle"
      state.pendingIntent = null
      state.generation += 1
      notifyListeners(state)
      return { reconciled: true, reason: "reconciled", refreshRan: true }
    }
    if (state.phase === "idle") {
      // Another reconcile already cleared this epoch with its own
      // evidence; current state is clear.
      return { reconciled: true, reason: "already-clear", refreshRan: true }
    }
    // A newer in-flight/unknown generation arose during the stale
    // refresh: it must not clear or vouch for what it never saw.
    return {
      reconciled: false,
      reason: state.phase === "outcome-unknown" ? "stale-generation" : "still-blocked",
      refreshRan: true,
    }
  }
  if (state.phase === "idle" && state.generation === capturedGeneration) {
    return { reconciled: true, reason: "already-clear", refreshRan: true }
  }
  return {
    reconciled: false,
    reason: state.phase === "idle" ? "stale-generation" : "still-blocked",
    refreshRan: true,
  }
}

export async function reconcileAfterRefreshDetailed(
  latch: MutationLatch,
  refresh: () => Promise<boolean>,
  options?: { timeoutMs?: number },
): Promise<ReconcileResult> {
  return reconcileCore(latch, refresh, options, null)
}

/**
 * Operation-specific reconcile: clear an outcome-unknown latch
 * only when `fetchEvidence` (which must refresh persisted state
 * and look up the exact record) returns evidence positively
 * matching `intent` — exact kind and id, record observed, refresh
 * exactly successful, status in the expected set. All #58
 * generation-binding, strict-`true`, typed not-run and deadline
 * semantics are preserved; wrong-id/missing/pending/opposite/
 * malformed evidence keeps the latch blocked. When the latch
 * recorded a pending intent at dispatch, `intent` must equal it.
 */
export async function reconcileWithEvidenceDetailed(
  latch: MutationLatch,
  intent: MutationIntent,
  fetchEvidence: () => Promise<MutationEvidence>,
  options?: { timeoutMs?: number },
): Promise<ReconcileResult> {
  let normalized: MutationIntent | null
  try {
    normalized = normalizeIntent(intent)
  } catch (error) {
    throw error instanceof TypeError ? error : new TypeError("Invalid mutation intent.")
  }
  if (normalized === null) throw new TypeError("Invalid mutation intent.")
  return reconcileCore(latch, fetchEvidence, options, normalized)
}

/** Boolean form of `reconcileAfterRefreshDetailed` for existing
 * callers; strict `true` only when the latch is clear at return. */
export async function reconcileAfterRefresh(
  latch: MutationLatch,
  refresh: () => Promise<boolean>,
): Promise<boolean> {
  const result = await reconcileAfterRefreshDetailed(latch, refresh)
  return result.reconciled === true
}

export type LatchDispatchResult<T> =
  | { dispatched: true; value: T }
  | { dispatched: false; reason: "in-flight" | "outcome-unknown" | "dispatch-active" }

/**
 * The action *resolved* with an outcome-unknown verdict shape
 * (e.g. `{ outcomeUnknown: true, status: 504 }`) instead of
 * throwing. Treating that as success would settle definite and
 * invite a blind duplicate retry, so the seams settle
 * outcome-unknown and throw this typed error carrying the value;
 * `onSuccess` never runs for it.
 */
export class MutationResolvedOutcomeUnknownError extends Error {
  readonly outcomeUnknown = true as const
  readonly value: unknown
  readonly status: number | undefined
  constructor(value: unknown, status: number | undefined) {
    super("Mutation resolved with an outcome-unknown verdict; its outcome is unconfirmed.")
    this.name = "MutationResolvedOutcomeUnknownError"
    this.value = value
    this.status = status
  }
}

/**
 * Inspect a resolved action value for a typed outcome-unknown
 * verdict, mirroring the classifier de-escalation rules: explicit
 * `outcomeUnknown === true`, a typed unknown `kind`, or a numeric
 * post-forward status (408/429/5xx) absent an explicit typed
 * `outcomeUnknown === false`. Ordinary records carry a string
 * `status` and are untouched. A throwing getter fails closed.
 */
function resolvedOutcomeUnknown(value: unknown): { unknown: boolean; status?: number } {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return { unknown: false }
  }
  let typedOutcomeUnknown: unknown
  let status: unknown
  let kind: unknown
  try {
    const record = value as Record<string, unknown>
    typedOutcomeUnknown = record.outcomeUnknown
    status = record.status
    kind = record.kind
  } catch {
    return { unknown: true }
  }
  const numericStatus = typeof status === "number" ? status : undefined
  if (typedOutcomeUnknown === true) return { unknown: true, status: numericStatus }
  if (kind === "outcome_unconfirmed" || kind === "timeout" || kind === "unavailable") {
    return { unknown: true, status: numericStatus }
  }
  if (typedOutcomeUnknown === false) return { unknown: false }
  if (numericStatus !== undefined &&
      (numericStatus === 408 || numericStatus === 429 || numericStatus >= 500)) {
    return { unknown: true, status: numericStatus }
  }
  return { unknown: false }
}

/**
 * Classify a dispatch error fail-closed (gritgrid-workbench #56/#57
 * GPT/Astra P2s). The classifier contract is synchronous strict
 * boolean: only an explicit `false` can settle definite, and even
 * then a typed client verdict cannot be de-escalated — an error
 * carrying `outcomeUnknown === true`, a typed `kind` of
 * `outcome_unconfirmed`/`timeout`/`unavailable`, or (absent an
 * explicit typed `outcomeUnknown === false` pre-forward verdict) a
 * post-forward status of 408/429/5xx settles outcome-unknown no
 * matter what the caller-supplied classifier claims. A classifier
 * that throws, returns a promise, or returns anything other than
 * `false` fails closed as outcome-unknown; an async classifier's
 * late rejection is observed. Typed fields are snapshotted once.
 */
function outcomeIsUnknown(
  isOutcomeUnknown: (error: unknown) => boolean,
  error: unknown,
): boolean {
  let typedOutcomeUnknown: unknown
  let status: unknown
  let kind: unknown
  try {
    if (error !== null && (typeof error === "object" || typeof error === "function")) {
      const record = error as Record<string, unknown>
      typedOutcomeUnknown = record.outcomeUnknown
      status = record.status
      kind = record.kind
    }
  } catch {
    return true
  }
  let verdict: unknown
  try {
    verdict = isOutcomeUnknown(error)
  } catch {
    return true
  }
  if (isThenable(verdict)) {
    observeRejection(verdict)
    return true
  }
  if (verdict !== false) return true
  if (typedOutcomeUnknown === true) return true
  if (kind === "outcome_unconfirmed" || kind === "timeout" || kind === "unavailable") {
    return true
  }
  if (typedOutcomeUnknown === false) return false
  if (typeof status === "number" && (status === 408 || status === 429 || status >= 500)) {
    return true
  }
  return false
}

export interface DispatchOptions<T> {
  /** Identifying descriptor recorded for operation-specific
   * reconcile if this dispatch settles outcome-unknown. */
  intent?: MutationIntent
  /** Held through under the latch, like the busy seam's handler. */
  onSuccess?: (value: T) => Promise<void> | void
  /** Finite bound on `onSuccess`; defaults to
   * `DEFAULT_ON_SUCCESS_TIMEOUT_MS`. Invalid values fail setup
   * before dispatch (definite not-sent), never silently unbounded. */
  onSuccessTimeoutMs?: number
}

function validateDispatchOptions<T>(
  options: DispatchOptions<T> | undefined,
): {
  onSuccess?: (value: T) => Promise<void> | void
  onSuccessTimeoutMs: number
  intent: MutationIntent | null
} {
  const onSuccess = options?.onSuccess
  const onSuccessTimeoutMs = options?.onSuccessTimeoutMs ?? DEFAULT_ON_SUCCESS_TIMEOUT_MS
  let intent: MutationIntent | null
  try {
    intent = normalizeIntent(options?.intent)
  } catch (error) {
    throw new MutationDispatchSetupError(
      error instanceof Error ? error : new TypeError("Invalid mutation intent."),
    )
  }
  if (onSuccess !== undefined && typeof onSuccess !== "function") {
    throw new MutationDispatchSetupError(new TypeError("onSuccess must be a function."))
  }
  if (!timeoutMsValid(onSuccessTimeoutMs)) {
    throw new MutationDispatchSetupError(
      new TypeError("onSuccessTimeoutMs must be a finite positive number."),
    )
  }
  return { onSuccess, onSuccessTimeoutMs, intent }
}

/** Run the success handler under the latch with a deadline; throws
 * the typed wrapper/timeout errors, settling is the caller's job. */
async function runOnSuccess<T>(
  value: T,
  onSuccess: ((value: T) => Promise<void> | void) | undefined,
  onSuccessTimeoutMs: number,
): Promise<void> {
  if (!onSuccess) return
  let outcome: DeadlineOutcome<void>
  try {
    outcome = await raceDeadline(() => onSuccess(value), onSuccessTimeoutMs)
  } catch (handlerError) {
    throw new BusyMutationOnSuccessError(value, handlerError)
  }
  if (outcome.timedOut) {
    throw new BusyMutationOnSuccessTimeoutError(value, onSuccessTimeoutMs)
  }
}

/**
 * Dispatch `action` at most once per latch acquisition. A second
 * call while in flight, or after an outcome-unknown settle, never
 * invokes `action` (dispatch-count pinned in tests). Errors whose
 * outcome cannot be proven definite settle outcome-unknown. The
 * latch is held through `onSuccess` (bounded by deadline) so a
 * second mutation cannot dispatch mid-refresh.
 */
export async function dispatchWithLatch<T>(
  latch: MutationLatch,
  action: () => Promise<T>,
  isOutcomeUnknown: (error: unknown) => boolean,
  options?: DispatchOptions<T>,
): Promise<LatchDispatchResult<T>> {
  const state = tryStateOf(latch)
  if (!state) {
    throw new MutationDispatchSetupError(
      new TypeError("Expected a MutationLatch created by this module."),
    )
  }
  if (typeof action !== "function" || typeof isOutcomeUnknown !== "function") {
    throw new MutationDispatchSetupError(
      new TypeError("action and isOutcomeUnknown must be functions."),
    )
  }
  const { onSuccess, onSuccessTimeoutMs, intent } = validateDispatchOptions(options)
  const token = acquireInternal(state, intent)
  if (!token) {
    return { dispatched: false, reason: refusalReason(state) }
  }
  state.seamDepth += 1
  try {
    let value: T
    try {
      value = await action()
    } catch (error) {
      settleInternal(
        state,
        token,
        outcomeIsUnknown(isOutcomeUnknown, error) ? "outcome-unknown" : "definite",
      )
      throw error
    }
    const resolved = resolvedOutcomeUnknown(value)
    if (resolved.unknown) {
      settleInternal(state, token, "outcome-unknown")
      throw new MutationResolvedOutcomeUnknownError(value, resolved.status)
    }
    try {
      await runOnSuccess(value, onSuccess, onSuccessTimeoutMs)
    } catch (handlerError) {
      settleInternal(state, token, "definite")
      throw handlerError
    }
    settleInternal(state, token, "definite")
    return { dispatched: true, value }
  } finally {
    state.seamDepth -= 1
  }
}

/** UI state a busy mutation drives: which control is busy, and
 * whether every mutation control is blocked. Either sync may be
 * omitted by surfaces that track only one of them. Syncs are a
 * synchronous contract: returning a promise is a setup/cleanup
 * fault, never silently unawaited. */
export interface BusyMutationUi<Id> {
  setBusyId?: (id: Id | null) => void
  syncMutationBlocked?: (blocked: boolean) => void
}

export type UiSyncPhase = "setup" | "cleanup" | "refusal"

/**
 * Invoke one UI sync. Returns null on synchronous success, or the
 * fault (thrown error, or an Error for an async sync). An async
 * sync's late rejection is observed and signalled via `onAsyncError`.
 */
function callUiSync(
  sync: () => unknown,
  onAsyncError?: (error: unknown) => void,
): unknown {
  let result: unknown
  try {
    result = sync()
  } catch (error) {
    return error ?? new Error("UI sync threw a nullish value.")
  }
  let thenable = false
  try {
    thenable = isThenable(result)
  } catch (error) {
    return error ?? new Error("UI sync threw a nullish value.")
  }
  if (thenable) {
    observeRejection(result, onAsyncError)
    return new Error("UI sync must be synchronous; it returned a promise.")
  }
  return null
}

function signalUiSyncError(
  onUiSyncError: ((error: unknown, phase: UiSyncPhase) => void) | undefined,
  error: unknown,
  phase: UiSyncPhase,
): void {
  try {
    onUiSyncError?.(error, phase)
  } catch {
    /* signalling must never mask the dispatch outcome */
  }
}

/**
 * Best-effort cleanup/refusal UI sync that cannot leave the UI
 * silently stale: a throwing sync is retried once on a microtask,
 * generation-gated so the retry can never clobber a newer
 * operation's busy/blocked state; if the retry also fails, the
 * fault is signalled via `onUiSyncError`. An async sync is
 * signalled immediately and its rejection observed.
 */
function resilientUiSync(
  state: LatchState,
  sync: () => unknown,
  phase: "cleanup" | "refusal",
  onUiSyncError: ((error: unknown, phase: UiSyncPhase) => void) | undefined,
): void {
  const generationAtSync = state.generation
  const fault = callUiSync(sync, (error) => signalUiSyncError(onUiSyncError, error, phase))
  if (fault === null) return
  if (fault instanceof Error && fault.message.startsWith("UI sync must be synchronous")) {
    signalUiSyncError(onUiSyncError, fault, phase)
    return
  }
  queueMicrotask(() => {
    if (state.generation !== generationAtSync) return
    // The deferred retry runs before the dispatch caller resumes;
    // hold seamDepth so a retry sync cannot dispatch or reconcile
    // reentrantly and erase/duplicate before the caller sees the
    // outcome (Astra R320 deferred-microtask row).
    state.seamDepth += 1
    let retryFault: unknown
    try {
      retryFault = callUiSync(sync, (error) =>
        signalUiSyncError(onUiSyncError, error, phase),
      )
    } finally {
      state.seamDepth -= 1
    }
    if (retryFault !== null) signalUiSyncError(onUiSyncError, retryFault, phase)
  })
}

/**
 * Dashboard dispatch seam (gritgrid-workbench #55-#57 GPT/Astra
 * P2s): the mutation-blocked UI state synchronises immediately on
 * dispatch, not only in `finally`, so cross-controls visually
 * disable while the first request is in flight.
 *
 * Order, all synchronous up to invoking `action`: snapshot and
 * validate options once (invalid id/timeout/callbacks fail as
 * typed definite-not-sent before acquiring), acquire the latch
 * (refused dispatch touches no busy state and best-effort re-syncs
 * blocked from the latch), set busy, sync blocked=true, then invoke
 * `action`. Post-acquire UI setup is inside the protected scope: if
 * it throws or returns a promise, the action was definitely not
 * sent, the latch settles definite by token, busy clears
 * best-effort, and a typed `MutationDispatchSetupError` propagates.
 *
 * The latch and blocked UI state are held through `onSuccess` (the
 * dashboard success refresh), bounded by `onSuccessTimeoutMs`
 * (default `DEFAULT_ON_SUCCESS_TIMEOUT_MS`): settling definite
 * before the refresh let a second mutation dispatch mid-refresh,
 * while an unbounded refresh wedged the latch behind a hung
 * handler. A deadline expiry settles definite and propagates
 * `BusyMutationOnSuccessTimeoutError`; the late handler completion
 * performs no latch/UI cleanup and cannot clobber a newer
 * operation. An `onSuccess` throw settles definite and propagates
 * `BusyMutationOnSuccessError`. A definite action failure settles
 * definite; an ambiguous one settles outcome-unknown and stays
 * blocked until `reconcileAfterRefresh` authoritatively succeeds.
 *
 * Cleanup UI syncs are best-effort and never mask the dispatch
 * outcome, but they are not silent: a throwing cleanup sync is
 * retried once, generation-gated, and signalled via
 * `onUiSyncError` if it still fails, so blocked UI cannot stay
 * stale-true (or stale-false) without a signal. The latch is
 * authoritative; the next dispatch or refusal re-syncs the UI.
 */
export async function dispatchBusyMutation<T, Id>(options: {
  latch: MutationLatch
  id: Id
  ui?: BusyMutationUi<Id>
  action: () => Promise<T>
  isOutcomeUnknown: (error: unknown) => boolean
  intent?: MutationIntent
  onSuccess?: (value: T) => Promise<void> | void
  onSuccessTimeoutMs?: number
  onUiSyncError?: (error: unknown, phase: UiSyncPhase) => void
}): Promise<LatchDispatchResult<T>> {
  // Snapshot every option exactly once before validating/acting, so
  // a getter-backed options object cannot change values mid-seam.
  const latch = options?.latch
  const id = options?.id
  const ui = options?.ui
  const action = options?.action
  const isOutcomeUnknown = options?.isOutcomeUnknown
  const onUiSyncError = options?.onUiSyncError
  const onSuccessOption = options?.onSuccess
  const onSuccessTimeoutOption = options?.onSuccessTimeoutMs
  const intentOption = options?.intent
  const setBusyId = ui?.setBusyId
  const syncMutationBlocked = ui?.syncMutationBlocked

  const state = tryStateOf(latch)
  if (!state) {
    throw new MutationDispatchSetupError(
      new TypeError("Expected a MutationLatch created by this module."),
    )
  }
  if (id === null || id === undefined || id === "" ||
      (typeof id === "number" && Number.isNaN(id))) {
    throw new MutationDispatchSetupError(
      new TypeError("Busy mutation id must not be null, undefined, empty or NaN."),
    )
  }
  if (typeof action !== "function" || typeof isOutcomeUnknown !== "function") {
    throw new MutationDispatchSetupError(
      new TypeError("action and isOutcomeUnknown must be functions."),
    )
  }
  if (setBusyId !== undefined && typeof setBusyId !== "function") {
    throw new MutationDispatchSetupError(new TypeError("ui.setBusyId must be a function."))
  }
  if (syncMutationBlocked !== undefined && typeof syncMutationBlocked !== "function") {
    throw new MutationDispatchSetupError(
      new TypeError("ui.syncMutationBlocked must be a function."),
    )
  }
  if (onUiSyncError !== undefined && typeof onUiSyncError !== "function") {
    throw new MutationDispatchSetupError(new TypeError("onUiSyncError must be a function."))
  }
  const { onSuccess, onSuccessTimeoutMs, intent } = validateDispatchOptions({
    onSuccess: onSuccessOption,
    onSuccessTimeoutMs: onSuccessTimeoutOption,
    intent: intentOption,
  })

  const token = acquireInternal(state, intent)
  if (!token) {
    state.seamDepth += 1
    try {
      if (syncMutationBlocked) {
        resilientUiSync(
          state,
          () => syncMutationBlocked(state.phase !== "idle"),
          "refusal",
          onUiSyncError,
        )
      }
    } finally {
      state.seamDepth -= 1
    }
    return { dispatched: false, reason: refusalReason(state) }
  }

  state.seamDepth += 1
  try {
    const setupFault =
      (setBusyId
        ? callUiSync(() => setBusyId(id), (error) =>
            signalUiSyncError(onUiSyncError, error, "setup"),
          )
        : null) ??
      (syncMutationBlocked
        ? callUiSync(() => syncMutationBlocked(true), (error) =>
            signalUiSyncError(onUiSyncError, error, "setup"),
          )
        : null)
    if (setupFault !== null) {
      // Definitely not sent: release the latch so a retry can
      // dispatch once the UI fault clears.
      settleInternal(state, token, "definite")
      throw new MutationDispatchSetupError(setupFault)
    }
    let value: T
    try {
      value = await action()
    } catch (error) {
      settleInternal(
        state,
        token,
        outcomeIsUnknown(isOutcomeUnknown, error) ? "outcome-unknown" : "definite",
      )
      throw error
    }
    const resolved = resolvedOutcomeUnknown(value)
    if (resolved.unknown) {
      settleInternal(state, token, "outcome-unknown")
      throw new MutationResolvedOutcomeUnknownError(value, resolved.status)
    }
    try {
      await runOnSuccess(value, onSuccess, onSuccessTimeoutMs)
    } catch (handlerError) {
      settleInternal(state, token, "definite")
      throw handlerError
    }
    settleInternal(state, token, "definite")
    return { dispatched: true, value }
  } finally {
    try {
      if (setBusyId) {
        resilientUiSync(state, () => setBusyId(null), "cleanup", onUiSyncError)
      }
      if (syncMutationBlocked) {
        resilientUiSync(
          state,
          () => syncMutationBlocked(state.phase !== "idle"),
          "cleanup",
          onUiSyncError,
        )
      }
    } finally {
      state.seamDepth -= 1
    }
  }
}
