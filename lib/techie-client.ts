/**
 * Typed Techie submission client (browser -> same-origin proxy only).
 *
 * POST /api/ai/orchestrator/techie/run  (proxy allowlist: exact
 * "orchestrator/techie/run" in lib/ceo-centre.ts). The approved-run
 * route is deliberately NOT admitted or referenced here: approval
 * decisions go through the existing owner-only approvals surface, and
 * re-entry/auto-resume stays out until session identity reaches the
 * backend (shared principal would break approver != requester, #110);
 * this slice only parses/displays approved-run results truthfully.
 *
 * No identity/approval fields are ever sent: the principal comes from
 * backend authentication (server-side proxy token) and sensitive work
 * returns waiting_for_approval + approval_id instead of executing.
 * Results are parsed fail-closed via lib/techie-status.ts; only
 * "completed" is success. Fetch is injectable for tests; no live calls
 * happen at import time.
 */
import {
  parseTechieRunResult,
  techieRunBody,
  techieStatusLabel,
  techieStatusTone,
  type StatusTone,
  type TechieRunResult,
} from "./techie-status.ts"

export const TECHIE_PROXY_PATH = "/api/ai/orchestrator/techie/run" as const
export const TECHIE_SUBMIT_TIMEOUT_MS = 75_000
/** Trusted proxy-generated marker: set ONLY on the pre-forward allowlist-miss 404. */
export const PRE_FORWARD_HEADER = "x-workbench-pre-forward"
export const PRE_FORWARD_ROUTE_NOT_ALLOWED = "route-not-allowed"

export type TechieFetch = (
  input: string,
  init: {
    method: string
    headers: Record<string, string>
    body: string
    cache: string
    redirect: string
    signal: AbortSignal
  },
) => Promise<{ ok: boolean; status: number; headers?: { get: (name: string) => string | null }; json: () => Promise<unknown> }>

export class TechieSubmitError extends Error {
  readonly status: number
  readonly kind: "validation" | "auth" | "forbidden" | "backend" | "timeout" | "unavailable" | "outcome_unconfirmed"
  constructor(kind: TechieSubmitError["kind"], status: number, message: string) {
    super(message)
    this.name = "TechieSubmitError"
    this.kind = kind
    this.status = status
  }
}

function errorForStatus(status: number, detail: string | null, preForward = false): TechieSubmitError {
  if (status === 401)
    return new TechieSubmitError("auth", status, "Your session has expired. Sign in again to submit to Techie.")
  if (status === 403)
    return new TechieSubmitError(
      "forbidden", status,
      detail ??
        "Techie refused this submission. Sensitive work needs a named principal and owner approval; nothing was executed.",
    )
  if (status === 422)
    return new TechieSubmitError("validation", status, detail ?? "The backend rejected the objective data.")
  if (status === 404 && preForward)
    return new TechieSubmitError("unavailable", status, "Techie backend is unavailable (route not activated yet). Nothing was executed.")
  if (status === 404)
    // Undifferentiated/upstream 404: request was forwarded, outcome unknown.
    return new TechieSubmitError("outcome_unconfirmed", status, "Techie outcome unconfirmed: the backend returned 404 after forwarding and may have received this submission. Do not resubmit; check Tasks/Approvals first.")
  if (status === 502 || status === 503)
    return new TechieSubmitError("outcome_unconfirmed", status, "Techie outcome unconfirmed: the backend may have received this submission. Do not resubmit; check Tasks/Approvals first.")
  if (status === 504)
    return new TechieSubmitError("timeout", status, "Techie timed out. Check Tasks/Approvals before resubmitting to avoid duplicates.")
  return new TechieSubmitError("backend", status, detail ?? `Techie submission failed (backend ${status}). Nothing is claimed executed.`)
}

/**
 * Submit one objective to canonical Techie intake. Throws
 * TechieSubmitError on transport/HTTP failure; a waiting_for_approval
 * or blocked outcome is a normal parsed result, not an exception.
 */
export async function submitTechieObjective(
  objective: string,
  options: { fetchImpl?: TechieFetch; timeoutMs?: number } = {},
): Promise<TechieRunResult> {
  const body = techieRunBody(objective)
  if (!body)
    throw new TechieSubmitError("validation", 0, "Enter an objective first (maximum 10,000 characters).")
  const fetchImpl =
    options.fetchImpl ?? (globalThis.fetch as unknown as TechieFetch | undefined)
  if (!fetchImpl)
    throw new TechieSubmitError("unavailable", 0, "Techie submission is unavailable in this environment.")
  const controller = new AbortController()
  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? TECHIE_SUBMIT_TIMEOUT_MS,
  )
  try {
    const response = await fetchImpl(TECHIE_PROXY_PATH, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      // Never replay the submission body to a redirect target (an
      // auth redirect must surface as a failure, not a followed
      // 200 that could read as a result).
      redirect: "error",
      signal: controller.signal,
    })
    if (response.status === 304 || response.status === 204 || response.status === 205) {
      // This client sends no conditional headers and Techie always
      // returns a JSON result object: a no-content/not-modified
      // reply to a submission is a contract violation whose outcome
      // is unconfirmed, never a definite "nothing executed".
      throw new TechieSubmitError(
        "outcome_unconfirmed",
        response.status,
        "Techie outcome unconfirmed: the backend returned no result for this submission and may have received it. Do not resubmit; check Tasks/Approvals first.",
      )
    }
    const payload: unknown = await response.json().catch(() => null)
    if (!response.ok) {
      const detail =
        payload !== null && typeof payload === "object" && "detail" in payload &&
        typeof (payload as { detail: unknown }).detail === "string"
          ? ((payload as { detail: string }).detail)
          : null
      throw errorForStatus(response.status, detail, response.headers?.get(PRE_FORWARD_HEADER) === PRE_FORWARD_ROUTE_NOT_ALLOWED)
    }
    return parseTechieRunResult(payload)
  } catch (error) {
    if (error instanceof TechieSubmitError) throw error
    if (error instanceof Error && error.name === "AbortError")
      throw errorForStatus(504, null)
    throw new TechieSubmitError(
      "unavailable", 0,
      "Techie is unavailable. Nothing is claimed executed; check Tasks before resubmitting.",
    )
  } finally {
    clearTimeout(timeout)
  }
}

export interface TechieResultDisplay {
  label: string
  tone: StatusTone
  headline: string
  detail: string
  approvalId: number | string | null
  receiptVerified: boolean
  correlationId: string | null
  agent: string | null
  taskPk: number | null
  taskPublicId: string | null
  runId: number | null
  assignedAgent: string | null
  /** Stringified completed result only; null otherwise. */
  resultText: string | null
}

/** Truthful display derivation: never claims execution unless verified. */
export function techieResultDisplay(result: TechieRunResult): TechieResultDisplay {
  const base = {
    label: techieStatusLabel(result.status),
    tone: techieStatusTone(result.status),
    approvalId: result.approvalId, receiptVerified: result.receiptVerified,
    correlationId: result.correlationId,
    agent: result.agent,
    taskPk: result.taskPk,
    taskPublicId: result.taskPublicId,
    runId: result.runId,
    assignedAgent: result.assignedAgent,
    resultText: null as string | null,
  }
  switch (result.status) {
    case "completed":
      return {
        ...base,
        headline: result.receiptVerified && result.actionPerformed
          ? "Techie completed the approved objective; approval consumption and the action are receipt-verified."
          : result.actionPerformed
          ? "Techie completed the objective; the backend verified the action."
          : "Techie completed the objective (no external action was performed).",
        detail: result.agent ? `Specialist: ${result.agent}.` : "See Tasks/Artifacts for evidence.",
        resultText:
          result.result === null || result.result === undefined
            ? null
            : typeof result.result === "string"
              ? result.result
              : JSON.stringify(result.result, null, 2),
      }
    case "waiting_for_approval":
      return {
        ...base,
        headline: "Waiting for owner approval — nothing has been executed.",
        detail:
          result.approvalId !== null
            ? `Approval #${result.approvalId} is pending in Approvals. Execution can only continue after an owner decision.`
            : "The backend gated this work but returned no approval id; treat it as not executed and check Approvals.",
      }
    case "blocked":
      return {
        ...base,
        headline: "Blocked by Techie policy — nothing was executed.",
        detail: result.error ?? "Review the objective and resubmit if appropriate.",
      }
    case "failed":
      return {
        ...base,
        headline: "Techie reported failure — do not treat this as done.",
        detail: result.error ?? "Check Tasks for the failure record.",
      }
    case "cancelled":
      return { ...base, headline: "Cancelled — nothing further was executed.", detail: result.error ?? "" }
    case "qa_pending":
    case "qa_reviewing":
      return {
        ...base,
        headline: "Executed output is awaiting QA — not yet completed.",
        detail: result.receiptVerified
          ? "Approval consumption is receipt-verified, but QA has not finalized it; refresh Tasks."
          : "Do not treat this as done until QA finalizes it; refresh Tasks.",
      }
    case "outcome_unknown":
      return {
        ...base,
        headline: "Outcome unknown — execution may or may not have happened.",
        detail: "Do not resubmit; check Tasks/Approvals for reconciliation first.",
      }
    case "unavailable":
      return {
        ...base,
        headline: "Techie is unavailable — backend route not activated yet; nothing was executed.",
        detail: result.error ?? "Retry only after the backend Techie route is live; check Tasks first.",
      }
    case "running":
    case "pending":
      return {
        ...base,
        headline: `Techie status: ${base.label.toLowerCase()} — not yet completed.`,
        detail: "Refresh Tasks for the persisted outcome.",
      }
    default:
      return {
        ...base,
        headline: "Techie returned an unrecognised status — outcome not verified.",
        detail: result.error ?? "Check Tasks/Approvals before resubmitting to avoid duplicates.",
      }
  }
}
