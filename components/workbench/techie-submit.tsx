"use client"

import * as React from "react"
import { Play, ShieldCheck, XCircle } from "lucide-react"
import {
  submitTechieObjective,
  techieResultDisplay,
  TechieSubmitError,
  type TechieResultDisplay,
} from "@/lib/techie-client"
import { BusyMutationOnSuccessError, BusyMutationOnSuccessTimeoutError, MutationDispatchSetupError, dispatchWithLatch, mutationLatchSnapshot, reconcileAfterRefreshDetailed, sharedMutationLatch, subscribeMutationLatch } from "@/lib/mutation-latch"
import { aiClient } from "@/lib/ai/client"

/**
 * Canonical Techie submission panel. Submits via the same-origin proxy
 * to orchestrator/techie/run only; approved-run is not admitted.
 * Renders backend status truthfully: waiting_for_approval shows the
 * approval id and states nothing executed; only completed is success.
 */
export function TechieSubmitPanel({
  canAct,
  signedIn,
  principalId,
  onSubmitted,
}: {
  canAct: boolean
  signedIn: boolean
  /** Authenticated user id; binds an outcome-unknown hold so
   * only that principal can reconcile it. */
  principalId?: string
  onSubmitted?: () => void | Promise<void>
}) {
  const [objective, setObjective] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  // Dispatch latch (#54 residual): outcome-unconfirmed submissions
  // hold until a successful persisted-state (Tasks+Approvals)
  // reconciliation; double-submit in one tick dispatches once.
  // Shared scope so a remounted panel keeps an outcome-unknown
  // hold instead of admitting a blind resubmit.
  const latchRef = React.useRef(sharedMutationLatch("techie-submit"))
  const [latchBlocked, setLatchBlocked] = React.useState(
    () => mutationLatchSnapshot(latchRef.current).blocked,
  )
  const syncLatch = () => setLatchBlocked(mutationLatchSnapshot(latchRef.current).blocked)
  // Cross-surface propagation: a sibling Techie panel sharing this
  // latch updates blocked UI synchronously on acquire/settle/
  // reconcile. Unsubscribe on unmount; no listener leak. (Techie
  // reconcile itself stays generic-refresh: a submission has no
  // identifying id before dispatch — explicit residual.)
  React.useEffect(
    () => subscribeMutationLatch(latchRef.current, (snapshot) => {
      setLatchBlocked(snapshot.blocked)
    }),
    [],
  )
  const [display, setDisplay] = React.useState<TechieResultDisplay | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (busy || !canAct) return
    setBusy(true)
    setError(null)
    setDisplay(null)
    try {
      const dispatched = await dispatchWithLatch(
        latchRef.current,
        () => submitTechieObjective(objective),
        (err) => !(err instanceof TechieSubmitError)
          || err.kind === "outcome_unconfirmed" || err.kind === "timeout"
          || err.kind === "unavailable"
          || (err.kind === "backend" && (err.status >= 500 || err.status === 408 || err.status === 429)),
        {
          principalId,
          // Latch held through the post-submit refresh (bounded),
          // so a second submission cannot dispatch mid-refresh.
          onSuccess: async (result) => {
            setDisplay(techieResultDisplay(result))
            if (result.status === "completed") setObjective("")
            await onSubmitted?.()
          },
        },
      )
      if (!dispatched.dispatched) {
        setError(dispatched.reason === "outcome-unknown"
          ? "A previous submission may already have been received. Check Tasks/Approvals and reconcile below before submitting again — do not resubmit blindly."
          : "A submission is already being sent. Wait for it to finish.")
        return
      }
    } catch (err) {
      setError(
        err instanceof BusyMutationOnSuccessTimeoutError
          ? "Your submission was received, but refreshing the latest state is taking longer than expected. Check Tasks/Approvals before submitting again — do not resubmit it."
          : err instanceof BusyMutationOnSuccessError
            ? "Your submission was received, but refreshing the latest state failed. Check Tasks/Approvals before submitting again — do not resubmit it."
            : err instanceof MutationDispatchSetupError
              ? "That submission was not sent because the interface failed to update. Nothing was submitted; try again."
              : err instanceof TechieSubmitError
                ? err.message
                : "Techie submission failed. Nothing is claimed executed.",
      )
    } finally {
      setBusy(false)
      syncLatch()
    }
  }

  async function onReconcile() {
    const result = await reconcileAfterRefreshDetailed(latchRef.current, async () => {
      const [tasks, approvals] = await Promise.allSettled([
        aiClient.getTasks(),
        aiClient.getApprovals(),
      ])
      return tasks.status === "fulfilled" && approvals.status === "fulfilled"
    }, { timeoutMs: 30_000, principalId })
    syncLatch()
    setError(result.reconciled
      ? null
      : !result.refreshRan
        ? "A submission is still being sent, so reconciliation was not run. Wait for it to finish, then reconcile before submitting again."
        : result.reason === "principal-mismatch"
          ? "A previous submission by a different signed-in user is still unreconciled. That user must sign in and reconcile it before submitting again."
          : result.reason === "refresh-timeout"
          ? "Reconciliation refresh timed out, so the previous submission is still unreconciled. Check Tasks/Approvals and try again before submitting."
          : "Reconciliation refresh did not fully succeed, so the previous submission is still unreconciled. Check Tasks/Approvals and try again before submitting.")
    if (result.reconciled) await onSubmitted?.()
  }

  const toneClass =
    display?.tone === "success"
      ? "statusBadge-success"
      : display?.tone === "warning"
        ? "statusBadge-warning"
        : display?.tone === "danger"
          ? "statusBadge-danger"
          : ""

  return (
    <section className="surfacePanel commandPanel" aria-label="Techie submission">
      <span className="workbenchEyebrow">TECHIE · CANONICAL INTAKE</span>
      <h3>Submit an objective to Techie</h3>
      <p>
        Techie classifies risk, applies policy, delegates to specialists and
        validates through QA. Sensitive work waits for owner approval instead
        of executing.
      </p>
      <form onSubmit={onSubmit}>
        <textarea
          aria-label="Techie objective"
          value={objective}
          maxLength={10000}
          onChange={(event) => setObjective(event.target.value)}
          placeholder="Research competitors and draft a summary."
          rows={4}
        />
        <button className="primaryButton" disabled={busy || latchBlocked || !objective.trim() || !canAct}>
          <Play className="size-4" />
          {busy ? "Submitting to Techie" : "Submit to Techie"}
        </button>
        {!canAct && (
          <small>
            {signedIn
              ? "Your role cannot submit objectives."
              : "Sign in to submit an objective."}
          </small>
        )}
      </form>
      {latchBlocked && !busy && (
        <button type="button" className="outlineButton" onClick={() => void onReconcile()}>
          I checked Tasks/Approvals — reconcile previous submission
        </button>
      )}
      {error && (
        <div className="errorBanner" role="alert">
          <XCircle className="size-4" />
          <span>{error}</span>
        </div>
      )}
      {display && (
        <div className="techieResult" role="status" aria-live="polite">
          <span className={`statusBadge ${toneClass}`}>
            <span className="statusBadgeDot" />
            {display.label}
          </span>
          <strong>{display.headline}</strong>
          {display.detail && <p>{display.detail}</p>}
          {display.approvalId !== null && (
            <p>
              <ShieldCheck className="size-4" /> Approval ID: {String(display.approvalId)}
            </p>
          )}
          {display.receiptVerified && <p>Approval receipt verified (single-use consumption confirmed by backend).</p>}
          {display.assignedAgent && <p>Assigned agent: {display.assignedAgent}</p>}
          {(display.taskPublicId || display.taskPk !== null) && (
            <small>Task: {display.taskPublicId ?? `#${display.taskPk}`}{display.taskPublicId && display.taskPk !== null ? ` (#${display.taskPk})` : ""}</small>
          )}
          {display.runId !== null && <small>Run: #{display.runId}</small>}
          {display.correlationId && <small>Correlation: {display.correlationId}</small>}
          {display.resultText && <pre>{display.resultText}</pre>}
        </div>
      )}
    </section>
  )
}
