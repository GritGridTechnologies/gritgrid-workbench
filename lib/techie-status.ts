/**
 * Techie canonical-intake contract for the Workbench (ADR-0001).
 *
 * Backend: POST /orchestrator/techie/run (gritgrid-ai PR #38/#39),
 * proxied as /api/ai/orchestrator/techie/run. The request carries no
 * identity or approval fields: the principal comes from backend
 * authentication and sensitive actions are gated server-side, returning
 * waiting_for_approval with a bound approval_id instead of executing.
 *
 * Truthful rendering rule: ONLY "completed" is success. waiting_for_
 * approval, blocked, failed, cancelled and any unrecognised status must
 * never render as success; unknown/malformed payloads fail closed to
 * "unknown". Pure and dependency-free; no fetching, no fake data.
 */

export const TECHIE_RUN_PATH = "/orchestrator/techie/run" as const

export type TechieStatus =
  | "completed"
  | "waiting_for_approval"
  | "blocked"
  | "failed"
  | "cancelled"
  | "running"
  | "pending"
  | "qa_pending"
  | "qa_reviewing"
  | "outcome_unknown"
  | "unavailable"
  | "unknown"

export interface TechieRunRequest {
  objective: string
  agent?: string
  capability?: string
  action?: string
  context?: Record<string, unknown>
}

export interface TechieRunResult {
  status: TechieStatus
  /** True only when the backend verified a performed action. */
  actionPerformed: boolean
  approvalRequired: boolean
  approvalId: number | string | null
  /** #110 approved-run: true only with a verified bound receipt (below). */
  approvalApproved: boolean
  /** Receipt id/approval/task binding verified; raw receipt never exposed. */
  receiptVerified: boolean
  correlationId: string | null
  agent: string | null
  /** Authoritative executor identity (gritgrid-ai #98): numeric DB PK. */
  taskPk: number | null
  taskPublicId: string | null
  runId: number | null
  assignedAgent: string | null
  /** Present only for completed results; never synthesised. */
  result: unknown
  error: string | null
}

const KNOWN: ReadonlySet<string> = new Set([
  "completed", "waiting_for_approval", "blocked", "failed",
  "cancelled", "running", "pending", "qa_pending", "qa_reviewing",
  "outcome_unknown", "unavailable",
])

/** Normalise any backend status string; unrecognised -> "unknown". */
export function normalizeTechieStatus(value: unknown): TechieStatus {
  if (typeof value !== "string") return "unknown"
  const v = value.trim().toLowerCase()
  return KNOWN.has(v) ? (v as TechieStatus) : "unknown"
}

export type StatusTone = "success" | "warning" | "danger" | "neutral"

/** Exact-match tone: substrings (e.g. "not_completed") never succeed. */
export function techieStatusTone(status: unknown): StatusTone {
  switch (normalizeTechieStatus(status)) {
    case "completed":
      return "success"
    case "waiting_for_approval":
    case "running":
    case "pending":
    case "qa_pending":
    case "qa_reviewing":
    case "outcome_unknown":
    case "unavailable":
      return "warning"
    case "blocked":
    case "failed":
    case "cancelled":
      return "danger"
    default:
      return "neutral"
  }
}

export function isTechieSuccess(status: unknown): boolean {
  return normalizeTechieStatus(status) === "completed"
}

const LABELS: Record<TechieStatus, string> = {
  completed: "Completed",
  waiting_for_approval: "Waiting for approval",
  blocked: "Blocked",
  failed: "Failed",
  cancelled: "Cancelled",
  running: "Running",
  pending: "Pending",
  qa_pending: "QA pending",
  qa_reviewing: "QA reviewing",
  outcome_unknown: "Outcome unknown",
  unavailable: "Techie unavailable",
  unknown: "Status not reported",
}

export function techieStatusLabel(status: unknown): string {
  return LABELS[normalizeTechieStatus(status)]
}

function approvalIdOf(v: unknown): number | string | null {
  if (typeof v === "number" && Number.isInteger(v) && v > 0) return v
  if (typeof v === "string" && /^[1-9][0-9]*$/.test(v)) return v
  return null
}
function positiveInt(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null
}
function boundedString(v: unknown): string | null {
  return typeof v === "string" && v.trim() && v.trim().length <= 200 ? v.trim() : null
}
/** Identity is display/reconciliation only, never authority. Conflicting
 *  task_id/task_pk or agent/assigned_agent aliases fail closed to null. */
function identityOf(root: Record<string, unknown>) {
  const pk = positiveInt(root.task_pk)
  const legacyPk = positiveInt(root.task_id)
  const taskPk = pk !== null && legacyPk !== null && pk !== legacyPk ? null : (pk ?? legacyPk)
  const pub = boundedString(root.task_public_id)
  const legacyPub = boundedString(root.task_id)
  const taskPublicId = pub !== null && legacyPub !== null && pub !== legacyPub ? null : (pub ?? legacyPub)
  const assigned = boundedString(root.assigned_agent)
  const agent = boundedString(root.agent)
  const assignedAgent = assigned !== null && agent !== null && assigned !== agent ? null : (assigned ?? agent)
  return { taskPk, taskPublicId, runId: positiveInt(root.run_id), assignedAgent }
}
/** Strict #110 receipt binding (P2): a receipt verifies only against a
 *  complete, non-conflicting authoritative identity. Missing task_pk /
 *  task_public_id / run_id / assigned_agent, alias conflicts, pending
 *  approval flags, extra receipt keys, or an approver equal to the
 *  requester all fail closed — an unbound receipt is never verified. */
function receiptVerifiedOf(root: Record<string, unknown>, status: TechieStatus): boolean {
  if (status !== "completed" && status !== "qa_pending") return false
  if (root.approval_approved !== true) return false
  if (root.approval_required !== false || root.requires_approval !== false) return false
  const approvalId = positiveInt(root.approval_id)
  const identity = identityOf(root)
  const taskPk = positiveInt(root.task_pk)
  if (approvalId === null || taskPk === null || identity.taskPk !== taskPk) return false
  if (boundedString(root.task_public_id) === null || identity.taskPublicId === null) return false
  if (identity.runId === null) return false
  if (boundedString(root.assigned_agent) === null || identity.assignedAgent === null) return false
  if (typeof root.correlation_id !== "string" ||
      !/^[A-Za-z0-9_-]{8,128}$/.test(root.correlation_id)) return false
  const requestedBy = boundedString(root.requested_by)
  if (requestedBy === null) return false
  const receipt = root.execution_receipt
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) return false
  const r = receipt as Record<string, unknown>
  if (Object.keys(r).sort().join(",") !== "approval_id,approved_by,id,task_id") return false
  const approvedBy = boundedString(r.approved_by)
  if (approvedBy === null || approvedBy.toLowerCase() === requestedBy.toLowerCase()) return false
  return r.approval_id === approvalId && r.id === `approval:${approvalId}` &&
    r.task_id === taskPk
}
/** Any approval/receipt claim on a result must verify, or nothing performs. */
function hasApprovalClaim(root: Record<string, unknown>): boolean {
  return (root.approval_approved !== undefined && root.approval_approved !== false) ||
    root.execution_receipt != null || root.approval_id != null ||
    root.approved_by != null
}
function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Parse a Techie run response fail-closed. A completed status carrying
 * approval flags is downgraded to waiting_for_approval (mirrors the
 * backend invariant); actionPerformed is honoured only on completed.
 */
export function parseTechieRunResult(payload: unknown): TechieRunResult {
  const root = asRecord(payload)
  if (!root) {
    return {
      status: "unknown", actionPerformed: false, approvalRequired: false,
      approvalId: null, approvalApproved: false, receiptVerified: false, correlationId: null, agent: null,
      taskPk: null, taskPublicId: null, runId: null, assignedAgent: null, result: null,
      error: "Backend returned a malformed Techie result.",
    }
  }
  let status = normalizeTechieStatus(root.status)
  const approvalRequired =
    root.approval_required === true || root.requires_approval === true
  if (status === "completed" && approvalRequired) status = "waiting_for_approval"
  if (status === "unavailable") {
    // Backend route absent/not activated: truthful unavailable, never
    // success, no result, no approval claim whatever payload says.
    return {
      status, actionPerformed: false, approvalRequired: false,
      approvalId: null, approvalApproved: false, receiptVerified: false,
      correlationId: typeof root.correlation_id === "string" ? root.correlation_id : null,
      agent: null, taskPk: null, taskPublicId: null, runId: null,
      assignedAgent: null, result: null,
      error: typeof root.error === "string" ? root.error : "Techie backend route is not available yet.",
    }
  }
  if (status === "waiting_for_approval") {
    // Waiting never performed the action, whatever the payload claims.
    return {
      status, actionPerformed: false, approvalRequired: true,
      approvalId: approvalIdOf(root.approval_id),
      approvalApproved: false, receiptVerified: false,
      correlationId: typeof root.correlation_id === "string" ? root.correlation_id : null,
      agent: identityOf(root).assignedAgent, ...identityOf(root),
      result: null,
      error: typeof root.error === "string" ? root.error : null,
    }
  }
  const receiptVerified = receiptVerifiedOf(root, status)
  return {
    status,
    // An approval claim without a verified bound receipt never performs.
    actionPerformed: status === "completed" && root.action_performed === true &&
      (!hasApprovalClaim(root) || receiptVerified),
    approvalRequired,
    approvalId: approvalIdOf(root.approval_id),
    approvalApproved: receiptVerified, receiptVerified,
    correlationId: typeof root.correlation_id === "string" ? root.correlation_id : null,
    agent: identityOf(root).assignedAgent, ...identityOf(root),
    result: status === "completed" ? (root.result ?? null) : null,
    error: typeof root.error === "string" ? root.error : null,
  }
}

/** Build a bounded request body, or null to fail closed client-side. */
export function techieRunBody(objective: string): TechieRunRequest | null {
  const trimmed = objective.trim()
  if (!trimmed || trimmed.length > 10_000) return null
  return { objective: trimmed }
}
