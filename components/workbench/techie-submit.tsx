"use client"

import * as React from "react"
import { Play, ShieldCheck, XCircle } from "lucide-react"
import {
  submitTechieObjective,
  techieResultDisplay,
  TechieSubmitError,
  type TechieResultDisplay,
} from "@/lib/techie-client"

/**
 * Canonical Techie submission panel. Submits via the same-origin proxy
 * to orchestrator/techie/run only; approved-run is not admitted.
 * Renders backend status truthfully: waiting_for_approval shows the
 * approval id and states nothing executed; only completed is success.
 */
export function TechieSubmitPanel({
  canAct,
  signedIn,
  onSubmitted,
}: {
  canAct: boolean
  signedIn: boolean
  onSubmitted?: () => void | Promise<void>
}) {
  const [objective, setObjective] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [display, setDisplay] = React.useState<TechieResultDisplay | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (busy || !canAct) return
    setBusy(true)
    setError(null)
    setDisplay(null)
    try {
      const result = await submitTechieObjective(objective)
      setDisplay(techieResultDisplay(result))
      if (result.status === "completed") setObjective("")
      await onSubmitted?.()
    } catch (err) {
      setError(
        err instanceof TechieSubmitError
          ? err.message
          : "Techie submission failed. Nothing is claimed executed.",
      )
    } finally {
      setBusy(false)
    }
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
        <button className="primaryButton" disabled={busy || !objective.trim() || !canAct}>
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
