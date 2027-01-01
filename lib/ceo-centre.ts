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
  /^orchestrator\/workflows\/[^/]+\/resume$/,
  /^artifacts(?:\/[^/]+)?$/,
  /^providers$/,
  /^memory(?:\/\d+)?$/,
  /^approvals(?:\/\d+\/(?:approve|reject))?$/,
  /^events$/,
  /^runs$/,
]

export function isAllowedAiPath(path: string): boolean {
  return ALLOWED_PATHS.some((pattern) => pattern.test(path))
}

/**
 * Backend-absent shapes (GPT 8275483839): the deployed backend has no
 * Techie run, catalog, or workflow-events routes while the orchestrator
 * is paused. These are denied pre-upstream with a clear unavailable
 * response — no token-bearing path to a nonexistent route is retained.
 * Panels stay unmounted; shapes return only with deployed routes.
 * (Workflow-events contract: gritgrid-ai PR #66 repository playback,
 * not a live API.)
 */
const BACKEND_ABSENT_PATHS = [
  /^orchestrator\/techie\/run$/,
  /^orchestrator\/catalog$/,
  /^orchestrator\/workflows\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/events(?:\/snapshot)?$/,
]

export function isBackendAbsentAiPath(path: string): boolean {
  return BACKEND_ABSENT_PATHS.some((pattern) => pattern.test(path))
}

/**
 * Method+path allowlist (G-W3): a path being known never authorises every
 * verb on it. The proxy must reject e.g. POST approvals, PUT tasks/{id}
 * or DELETE health before auth/upstream, so the server-side backend
 * credential is only ever attached to the exact contract shapes below.
 * Techie/catalog/workflow-events shapes are NOT listed (backend-absent,
 * denied via isBackendAbsentAiPath) and their dashboard panels stay
 * gated off until the deployed backend exposes those routes.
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
  [["POST"], /^orchestrator\/workflows\/[^/]+\/resume$/],
  [["GET"], /^artifacts(?:\/[^/]+)?$/],
  [["GET"], /^providers$/],
  [["GET", "POST"], /^memory$/],
  [["PUT", "DELETE"], /^memory\/\d+$/],
  [["GET"], /^approvals$/],
  [["POST"], /^approvals\/\d+\/(?:approve|reject)$/],
  [["GET"], /^events$/],
  [["GET"], /^runs$/],
]

export function isAllowedAiMethodPath(method: string, path: string): boolean {
  const verb = method.toUpperCase()
  return ALLOWED_METHOD_PATHS.some(
    ([methods, pattern]) => methods.includes(verb) && pattern.test(path),
  )
}

/**
 * Bounded per-route query-parameter allowlist for the /api/ai proxy
 * (P2-1, Astra R159/R165). The raw query string is never forwarded
 * verbatim: only the parameters the dashboard client actually sends
 * (lib/ai/client.ts audit at the #49 head: tasks.status, memory.query,
 * approvals.status, events/runs.limit) may cross, each value-validated,
 * and the forwarded search is canonically rebuilt from the validated
 * pairs. Every other method+path shape accepts no query parameters at
 * all — including speculative artifacts status/limit and
 * memory_type, which no call site sends. Unknown, duplicate,
 * malformed, encoded-key, oversized or control/bidi-bearing input
 * fails closed pre-upstream; nothing is stripped or truncated, since
 * silently widening a result set is worse than a visible 400.
 * Approvals status excludes the backend "consumed" value: the client
 * contract is pending/approved/rejected only. Limit ceiling 1000
 * (R159) vs 100 (R162) and the status vocabularies remain GPT
 * dispositions owed; the bounds here are the conservative build-core
 * choice and must be revisited if GPT rules otherwise.
 */
export type ProxyQueryResult = { ok: true; search: string } | { ok: false }

const MAX_RAW_SEARCH_LENGTH = 1024
const MAX_MEMORY_QUERY_LENGTH = 256
const MAX_LIMIT = 1000
// C0/C1 controls, DEL, bidi overrides/isolates and directional marks
// must never ride a forwarded query value into upstream logs.
const FORBIDDEN_QUERY_CHARS =
  /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/

interface ProxyQueryParamPolicy {
  name: string
  validate: (value: string) => boolean
}

const QUERY_POLICIES: ReadonlyArray<{
  method: string
  pattern: RegExp
  params: readonly ProxyQueryParamPolicy[]
}> = [
  {
    method: "GET",
    pattern: /^tasks$/,
    params: [
      { name: "status", validate: (v) => /^[a-z][a-z0-9_-]{0,31}$/.test(v) },
    ],
  },
  {
    method: "GET",
    pattern: /^memory$/,
    params: [
      {
        name: "query",
        validate: (v) =>
          [...v].length <= MAX_MEMORY_QUERY_LENGTH &&
          v.trim().length > 0 &&
          !FORBIDDEN_QUERY_CHARS.test(v),
      },
    ],
  },
  {
    method: "GET",
    pattern: /^approvals$/,
    params: [
      {
        name: "status",
        validate: (v) => v === "pending" || v === "approved" || v === "rejected",
      },
    ],
  },
  {
    method: "GET",
    pattern: /^events$/,
    params: [{ name: "limit", validate: isBoundedLimit }],
  },
  {
    method: "GET",
    pattern: /^runs$/,
    params: [{ name: "limit", validate: isBoundedLimit }],
  },
]

function isBoundedLimit(value: string): boolean {
  // Canonical decimal only: no sign, spaces, leading zeros or fractions.
  if (!/^[1-9][0-9]{0,3}$/.test(value)) return false
  return Number(value) <= MAX_LIMIT
}

function strictDecodeQueryValue(raw: string): string | null {
  // Raw "+" is form-encoding for space; the dashboard client always
  // percent-encodes, so a raw plus is ambiguous hand-crafted input.
  if (raw.includes("+")) return null
  // Every % must be a well-formed escape before decoding.
  if (/%(?![0-9A-Fa-f]{2})/.test(raw)) return null
  try {
    return decodeURIComponent(raw)
  } catch {
    return null // invalid UTF-8 sequence
  }
}

export function validateProxyQuery(
  method: string,
  path: string,
  rawSearch: string,
): ProxyQueryResult {
  if (rawSearch === "") return { ok: true, search: "" }
  if (!rawSearch.startsWith("?") || rawSearch.length > MAX_RAW_SEARCH_LENGTH) {
    return { ok: false }
  }
  // Raw search must be plain ASCII with no spaces, controls or
  // fragment marker; non-ASCII values arrive percent-encoded from the
  // client and are judged after strict decoding, never raw.
  if (/[^\x21-\x7e]/.test(rawSearch) || rawSearch.includes("#")) {
    return { ok: false }
  }
  const policy = QUERY_POLICIES.find(
    (entry) => entry.method === method.toUpperCase() && entry.pattern.test(path),
  )
  if (!policy) return { ok: false }
  const segments = rawSearch.slice(1).split("&")
  if (segments.length > policy.params.length) return { ok: false }
  const seen = new Set<string>()
  const pairs: string[] = []
  for (const segment of segments) {
    const eq = segment.indexOf("=")
    // Exactly one raw "=" per segment: encoded separators (%26/%3D)
    // stay inside the value and are re-encoded on rebuild.
    if (eq <= 0 || segment.indexOf("=", eq + 1) !== -1) return { ok: false }
    const key = segment.slice(0, eq)
    // Plain-spelling keys only: an encoded key (%73tatus) never
    // aliases an allowlisted parameter.
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(key) || seen.has(key)) return { ok: false }
    seen.add(key)
    const param = policy.params.find((entry) => entry.name === key)
    if (!param) return { ok: false }
    const value = strictDecodeQueryValue(segment.slice(eq + 1))
    if (value === null || value === "" || !param.validate(value)) {
      return { ok: false }
    }
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
  }
  return { ok: true, search: `?${pairs.join("&")}` }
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
