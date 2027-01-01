/**
 * Pure, dependency-free logic for the W6 CEO control centre: proxy path
 * allowlist, CEO goal submission contracts, workflow grouping/result
 * parsing, and display derivations. No secrets, no fetching, no fake data:
 * every value here is derived only from backend payloads already loaded.
 *
 * Backend contracts (gritgrid-ai PR #16 tree, app/api/main.py):
 * - POST /api/agents/ceo/tasks {goal, context?}  -> plan only, status "planned"
 * - POST /orchestrator/run {objective}           -> plan + execute
 * - POST /orchestrator/workflows/{id}/resume     -> resume persisted workflow
 * - GET  /artifacts/{artifact_id}                -> artifact detail
 * Observability/external-API routes are a parallel stream and are NOT
 * referenced here; nothing in this module invents a backend endpoint.
 */
import type { AgentSummary, TaskRecord } from "./ai/types.ts"

/**
 * Exact proxy allowlist (paths without the /api/ai prefix). Approval
 * decisions keep their exact numeric shape so the approver credential can
 * only ever be selected by isApprovalDecisionRequest, never by this list.
 */
const ALLOWED_PATHS = [
  /^health$/,
  /^agents(?:\/[^/]+)?$/,
  /^agents\/ceo\/tasks$/,
  /^workforce\/status$/,
  /^tasks(?:\/[^/]+)?(?:\/execute|\/cancel)?$/,
  /^orchestrator\/run$/,
  /^orchestrator\/techie\/run$/,
  /^orchestrator\/catalog$/,
  /^orchestrator\/workflows\/[^/]+\/resume$/,
  /^artifacts(?:\/[^/]+)?$/,
  /^providers$/,
  /^memory(?:\/\d+)?$/,
  /^approvals(?:\/\d+\/(?:approve|reject))?$/,
  /^events$/,
  // Live Map/Playback proposed paths (gritgrid-ai PR #66 repository
  // playback contract, not a live API; no activated backend HTTP route):
  // exact workflow-events shapes only, workflow id restricted to the
  // client charset so dot segments can never normalise upstream into a
  // different path. OWNER-only + GET-only enforced in
  // lib/workbench-helpers.ts and the proxy route.
  /^orchestrator\/workflows\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/events$/,
  /^orchestrator\/workflows\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/events\/snapshot$/,
  /^runs$/,
]

export function isAllowedAiPath(path: string): boolean {
  return ALLOWED_PATHS.some((pattern) => pattern.test(path))
}

/**
 * Method+path allowlist (G-W3): a path being known never authorises every
 * verb on it. The proxy must reject e.g. POST approvals, PUT tasks/{id}
 * or DELETE health before auth/upstream, so the server-side backend
 * credential is only ever attached to the exact contract shapes below.
 * Techie/catalog/workflow-events shapes stay listed for contract
 * compatibility, but their dashboard panels are gated off until the
 * deployed backend exposes those routes (see workforce-dashboard).
 */
const ALLOWED_METHOD_PATHS: ReadonlyArray<readonly [readonly string[], RegExp]> = [
  [["GET"], /^health$/],
  [["GET"], /^agents(?:\/[^/]+)?$/],
  [["POST"], /^agents\/ceo\/tasks$/],
  [["GET"], /^workforce\/status$/],
  [["GET", "POST"], /^tasks$/],
  [["GET"], /^tasks\/[^/]+$/],
  [["POST"], /^tasks\/[^/]+\/(?:execute|cancel)$/],
  [["POST"], /^orchestrator\/run$/],
  [["POST"], /^orchestrator\/techie\/run$/],
  [["GET"], /^orchestrator\/catalog$/],
  [["POST"], /^orchestrator\/workflows\/[^/]+\/resume$/],
  [["GET"], /^artifacts(?:\/[^/]+)?$/],
  [["GET"], /^providers$/],
  [["GET", "POST"], /^memory$/],
  [["PUT", "DELETE"], /^memory\/\d+$/],
  [["GET"], /^approvals$/],
  [["POST"], /^approvals\/\d+\/(?:approve|reject)$/],
  [["GET"], /^events$/],
  [["GET"], /^orchestrator\/workflows\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/events(?:\/snapshot)?$/],
  [["GET"], /^runs$/],
]

export function isAllowedAiMethodPath(method: string, path: string): boolean {
  const verb = method.toUpperCase()
  return ALLOWED_METHOD_PATHS.some(
    ([methods, pattern]) => methods.includes(verb) && pattern.test(path),
  )
}

export type AgentAvailability = "available" | "unavailable" | "unknown"

export function agentAvailability(agent: AgentSummary): AgentAvailability {
  const value =
    agent.availability ??
    agent.status ??
    (typeof agent.available === "boolean"
      ? agent.available
        ? "available"
        : "unavailable"
      : undefined)
  if (!value) return "unknown"
  if (/^(available|online|ready)$/i.test(value)) return "available"
  if (/^(unavailable|offline|disabled)$/i.test(value)) return "unavailable"
  return "unknown"
}

export type CeoMode = "plan" | "execute"

/** Backend CEOGoalRequest caps goal at 10000 chars; mirror it client-side. */
export const CEO_GOAL_MAX_LENGTH = 10_000

export interface CeoSubmission {
  path: "/agents/ceo/tasks" | "/orchestrator/run"
  body: { goal: string } | { objective: string }
}

/**
 * Map a CEO goal + mode onto the existing backend contract. "plan" only
 * persists a plan (tasks are not executed); "execute" plans and executes.
 * Returns null for an empty/oversized goal so callers fail closed.
 */
export function ceoSubmission(mode: CeoMode, goal: string): CeoSubmission | null {
  const trimmed = goal.trim()
  if (!trimmed || trimmed.length > CEO_GOAL_MAX_LENGTH) return null
  return mode === "plan"
    ? { path: "/agents/ceo/tasks", body: { goal: trimmed } }
    : { path: "/orchestrator/run", body: { objective: trimmed } }
}

export interface WorkflowGroup {
  workflowId: string
  tasks: TaskRecord[]
  counts: Record<string, number>
  /** Display derivation from loaded task statuses; not a backend field. */
  derivedStatus: string
}

export function deriveWorkflowStatus(statuses: string[]): string {
  if (statuses.length === 0) return "unknown"
  if (statuses.every((s) => s === "completed")) return "completed"
  if (statuses.some((s) => s === "failed")) return "failed"
  if (statuses.some((s) => s === "running")) return "running"
  if (statuses.some((s) => s === "waiting_for_approval")) return "waiting_for_approval"
  if (statuses.some((s) => s === "blocked")) return "blocked"
  if (statuses.every((s) => s === "cancelled")) return "cancelled"
  return "pending"
}

/** Group loaded tasks by their backend workflow_id; ungrouped tasks omitted. */
export function groupWorkflows(tasks: TaskRecord[]): WorkflowGroup[] {
  const byId = new Map<string, TaskRecord[]>()
  for (const task of tasks) {
    if (!task.workflow_id) continue
    const list = byId.get(task.workflow_id) ?? []
    list.push(task)
    byId.set(task.workflow_id, list)
  }
  return [...byId.entries()]
    .map(([workflowId, group]) => {
      const counts: Record<string, number> = {}
      for (const task of group) counts[task.status] = (counts[task.status] ?? 0) + 1
      return {
        workflowId,
        tasks: group,
        counts,
        derivedStatus: deriveWorkflowStatus(group.map((t) => t.status)),
      }
    })
    .sort((a, b) => a.workflowId.localeCompare(b.workflowId))
}

export type DependencyState = "none" | "satisfied" | "waiting" | "unknown"

/**
 * Whether a task's depends_on entries are satisfied by the loaded tasks.
 * A dependency not present in the loaded set is "unknown", never assumed met.
 */
export function dependencyState(task: TaskRecord, loaded: TaskRecord[]): DependencyState {
  const deps = task.depends_on ?? []
  if (deps.length === 0) return "none"
  const byTaskId = new Map(loaded.map((t) => [t.task_id, t]))
  let unknown = false
  for (const dep of deps) {
    const found = byTaskId.get(dep)
    if (!found) unknown = true
    else if (found.status !== "completed") return "waiting"
  }
  return unknown ? "unknown" : "satisfied"
}

export interface WorkflowResultTask {
  taskId: string
  title: string | null
  agent: string | null
  status: string
  dependsOn: string[]
  error: string | null
}

export interface WorkflowResultSummary {
  workflowId: string | null
  status: string | null
  goal: string | null
  summary: string | null
  missingInformation: string[]
  counts: Record<string, number>
  tasks: WorkflowResultTask[]
  failures: { taskId: string; agent: string | null; error: string | null }[]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}
function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null
}
function asStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []
}

/**
 * Tolerantly parse a CEO plan/execute/resume response (top-level fields plus
 * nested workflow_result from build_workflow_result). Unknown shapes yield
 * nulls/empties rather than invented values.
 */
export function summarizeCeoResult(payload: unknown): WorkflowResultSummary {
  const root = asRecord(payload) ?? {}
  const result = asRecord(root.workflow_result) ?? {}
  const rawTasks = Array.isArray(root.tasks) ? root.tasks : result.tasks
  const tasks: WorkflowResultTask[] = (Array.isArray(rawTasks) ? rawTasks : [])
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) => ({
      taskId: asString(entry.task_id) ?? String(entry.id ?? "unknown"),
      title: asString(entry.title),
      agent: asString(entry.assigned_agent) ?? asString(entry.agent),
      status: asString(entry.status) ?? "unknown",
      dependsOn: asStringList(entry.depends_on),
      error: asString(entry.error),
    }))
  const counts: Record<string, number> = {}
  const rawCounts = asRecord(result.counts)
  if (rawCounts) {
    for (const [key, value] of Object.entries(rawCounts)) {
      if (typeof value === "number") counts[key] = value
    }
  } else {
    for (const task of tasks) counts[task.status] = (counts[task.status] ?? 0) + 1
  }
  const failures = (Array.isArray(result.failures) ? result.failures : [])
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) => ({
      taskId: asString(entry.task_id) ?? "unknown",
      agent: asString(entry.agent),
      error: asString(entry.error),
    }))
  return {
    workflowId: asString(root.workflow_id) ?? asString(result.workflow_id) ?? asString(root.run_id),
    status: asString(root.status) ?? asString(result.status),
    goal: asString(root.goal) ?? asString(result.goal),
    summary: asString(root.summary) ?? asString(result.summary),
    missingInformation: asStringList(root.missing_information),
    counts,
    tasks,
    failures,
  }
}

/** Flatten provider routing {capability: provider|null} into display rows. */
export function providerRoutingRows(
  routing: Record<string, string | null> | undefined,
): { capability: string; provider: string | null }[] {
  if (!routing) return []
  return Object.entries(routing)
    .map(([capability, provider]) => ({ capability, provider }))
    .sort((a, b) => a.capability.localeCompare(b.capability))
}

/**
 * Artifact URL policy (issue #8 review P2) — documented constraint.
 *
 * Artifact `location` values are provider-reported by the backend
 * (ArtifactRecord.location); this repo has no artifact storage/CDN
 * configuration and no fixed host to allowlist — providers return
 * their own hosted URLs, so restricting to one host would silently
 * break existing previews. Arbitrary HTTPS hosts are therefore an
 * accepted product requirement, bounded by:
 * - HTTPS only (plain HTTP is rejected; it was already blocked for
 *   images by the CSP img-src https: policy, so no preview regresses);
 * - no embedded credentials, no whitespace/control characters, and no
 *   non-HTTPS schemes (javascript:/data:/ftp:/relative paths rejected);
 * - the URL only ever comes from the authenticated backend through the
 *   server-side gateway, never from user input in the browser;
 * - preview <img> renders with referrerPolicy="no-referrer" so the
 *   Workbench URL is not leaked to the artifact host.
 * Revisit and allowlist specific host(s) in both this function and the
 * CSP img-src directive (lib/security-headers.ts) once the backend
 * publishes a fixed artifact storage/CDN host.
 */
export function safeArtifactUrl(location: string | null | undefined): string | null {
  if (!location || !/^https:\/\/[^\s]+$/i.test(location)) return null
  try {
    const url = new URL(location)
    if (url.protocol !== "https:" || url.username || url.password) return null
    return location
  } catch {
    return null
  }
}
