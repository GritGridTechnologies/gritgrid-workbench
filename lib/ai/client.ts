import type {
  AgentSummary,
  AiHealth,
  ArtifactRecord,
  ApprovalDecision,
  ApprovalRecord,
  EventRecord,
  MemoryCreateInput,
  MemoryRecord,
  MemoryUpdateInput,
  ObjectiveResult,
  ProviderCatalog,
  ProviderRecord,
  RunRecord,
  TaskCreateInput,
  TaskRecord,
  CEOTaskRequest,
  CEOTaskResponse,
  WorkforceStatus,
} from "./types"

import {
  backendBaseUrlAllowedForEnv,
  cancelBounded,
  MUTATION_UPSTREAM_TIMEOUT_MS,
  normalizeBackendBaseUrl,
  PROXY_MUTATION_RESPONSE_MAX_BYTES,
  PROXY_READ_RESPONSE_MAX_BYTES,
  PROXY_REQUEST_BODY_TIMEOUT_MS,
  READ_UPSTREAM_TIMEOUT_MS,
  type BackendTokenKind,
} from "../workbench-helpers.ts"

export { MUTATION_UPSTREAM_TIMEOUT_MS }

// The browser talks only to the same-origin proxy; its timeout must exceed
// the proxy's upstream timeout so the proxy diagnostic is not lost. Budgets
// are derived from the shared upstream/body constants (Astra R89) so the
// slack can never silently shrink to zero or negative by editing one side:
// read 35s = 25s upstream + 10s; mutation 75s = 10s pre-forward body +
// 60s upstream + 5s. CEO plan/execute can legitimately run longer than a
// read; a 12s upstream abort left the UI "Submitting goal" then failed a
// request the backend may still have persisted (duplicate on retry).
export const REQUEST_TIMEOUT_MS = READ_UPSTREAM_TIMEOUT_MS + 10_000
const UPSTREAM_TIMEOUT_MS = READ_UPSTREAM_TIMEOUT_MS
export const MUTATION_REQUEST_TIMEOUT_MS =
  PROXY_REQUEST_BODY_TIMEOUT_MS + MUTATION_UPSTREAM_TIMEOUT_MS + 5_000

export class BackendConfigError extends Error {
  constructor(message: string) { super(message); this.name = "BackendConfigError" }
}
export class BackendTimeoutError extends Error {
  constructor() { super("AI Workforce backend timed out"); this.name = "BackendTimeoutError" }
}
export class BackendUnreachableError extends Error {
  constructor() { super("AI Workforce backend is unavailable"); this.name = "BackendUnreachableError" }
}
/** Post-forward ambiguous mutation failure: may already be persisted. */
export class BackendOutcomeUnknownError extends Error {
  constructor() {
    super("AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly")
    this.name = "BackendOutcomeUnknownError"
  }
}

/**
 * The caller's signal was already aborted (or the timeout budget was
 * invalid/expired) before anything was forwarded upstream: definitively
 * not persisted, so this is pre-forward — never outcome-unknown (R89).
 */
export class BackendAbortedBeforeForwardError extends Error {
  constructor(message = "Request was aborted before forwarding") {
    super(message)
    this.name = "BackendAbortedBeforeForwardError"
  }
}

export class AiApiError extends Error {
  readonly status: number
  /**
   * Method-aware ambiguity for classifiers: true only when this was
   * a mutation whose outcome may already be persisted (post-forward
   * 5xx/408/429, 304, invalid/scalar 2xx, timeout/abort or network
   * failure after sending), so a status-only consumer must not
   * invite a blind retry. Definite responses — 4xx incl. 409/422/
   * 425, marked pre-forward failures, pre-send aborts — and every
   * read failure (incl. read 408/429/timeout, which share statuses
   * with ambiguous mutations) carry false.
   */
  readonly outcomeUnknown: boolean
  constructor(message: string, status: number, outcomeUnknown: boolean) {
    super(message)
    this.name = "AiApiError"
    this.status = status
    this.outcomeUnknown = outcomeUnknown
  }
}

/** Clamped delta-seconds Retry-After (1-300s), or null if absent/invalid. */
export function clampedRetryAfterSeconds(value: string | null): number | null {
  if (value === null || !/^\d{1,6}$/.test(value.trim())) return null
  return Math.min(300, Math.max(1, Number(value.trim())))
}

/**
 * Largest timeout `setTimeout` accepts without overflow: above
 * 2^31 - 1 ms both Node and browsers clamp/wrap the delay to ~1 ms,
 * which would abort a request almost immediately instead of after the
 * intended budget. Budgets above this (like 0/negative/NaN/Infinity)
 * fail closed before forwarding rather than being silently clamped to
 * a ~24-day deadline nobody asked for; production budgets are
 * 25s/60s upstream and 35s/75s browser, far below the bound.
 */
export const MAX_TIMEOUT_MS = 2_147_483_647

function timeoutBudgetValid(timeoutMs: number): boolean {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS
}

/**
 * Link a caller signal into our deadline controller. A caller signal in
 * `init` must never be silently dropped by overwriting `signal:` (R89):
 * an already-aborted caller aborts the controller immediately, and a
 * later caller abort (e.g. browser disconnect via the route's
 * request.signal) cancels the upstream wait instead of running to the
 * full timeout. Returns the unlink cleanup.
 */
function linkCallerSignal(
  controller: AbortController,
  caller: AbortSignal | null | undefined,
): () => void {
  if (!caller) return () => undefined
  if (caller.aborted) {
    controller.abort()
    return () => undefined
  }
  const onAbort = () => controller.abort()
  caller.addEventListener("abort", onAbort, { once: true })
  return () => caller.removeEventListener("abort", onAbort)
}

/**
 * Hard deadline race (R89): aborting the controller is not by itself a
 * bound if a fetch/body implementation ignores the signal — a stalled
 * reader.read()/response.json() would hang past the timeout forever.
 * Racing the abort event makes the deadline hard; the losing promise
 * keeps its race handlers, so a later rejection is never unhandled.
 */
async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new DOMException("aborted", "AbortError"))
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

/**
 * Fetch under the hard deadline, with loser cancellation: if the abort
 * wins but the fetch implementation ignores the signal and later
 * resolves anyway, its response body is cancelled (bounded) instead of
 * being abandoned unread. The rejection is not delayed waiting for the
 * loser. Residual, bounded: a fetch that never settles has no response
 * to cancel — the underlying connection stays held by the fetch
 * implementation until it settles or the platform reaps it; nothing
 * here can force-cancel a promise that ignores AbortSignal.
 */
async function raceFetch(promise: Promise<Response>, signal: AbortSignal): Promise<Response> {
  try {
    return await raceAbort(promise, signal)
  } catch (error) {
    void promise
      .then((response) =>
        response.body ? cancelBounded(() => response.body!.cancel()) : undefined,
      )
      .catch(() => undefined)
    throw error
  }
}

/**
 * Browser JSON body read via an explicit reader instead of
 * `response.json()`: json() locks the stream, so on deadline abort
 * `response.body.cancel()` is a no-op/rejection against the locked
 * stream and the stalled body is never actually cancelled. A reader we
 * own can always be cancelled (bounded). Parse failure/empty/oversize
 * yields null, matching the previous `json().catch(() => null)`
 * contract; oversize is capped at the same limits the proxy enforces,
 * so a larger body is by definition not a well-formed proxy response.
 * A non-abort stream/read error (including getReader() itself
 * throwing, e.g. a locked stream) likewise yields null (Astra R130):
 * the HTTP status is already known, so the caller must preserve its
 * semantics — a definite 401, a read 429 with Retry-After, a marked
 * pre-forward 503 — instead of collapsing to status 0. Returning
 * null does not weaken mutation ambiguity: the caller still maps a
 * null payload on a post-forward mutation 5xx/408/429 or 2xx to
 * outcome-unknown. Only a deadline/caller abort (signal aborted)
 * rethrows, preserving the timeout path.
 */
async function readJsonPayload(
  response: Response,
  signal: AbortSignal,
  limit: number,
): Promise<unknown> {
  if (!response.body) return null
  let reader: ReadableStreamDefaultReader<Uint8Array>
  try {
    reader = response.body.getReader()
  } catch (error) {
    if (signal.aborted) throw error
    return null
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await raceAbort(reader.read(), signal)
      if (done) break
      total += value.byteLength
      if (total > limit) {
        await cancelBounded(() => reader.cancel())
        return null
      }
      chunks.push(value)
    }
  } catch (error) {
    // Capture abort state BEFORE awaiting cancellation (Astra P3 on
    // gritgrid-workbench #46): an abort landing during the bounded
    // cancel must not retroactively convert a non-abort stream error
    // (status already known) into a rethrow that collapses to
    // status 0. Only an abort already in effect when the read failed
    // follows the timeout path.
    const abortedAtFailure = signal.aborted
    await cancelBounded(() => reader.cancel())
    if (abortedAtFailure) throw error
    return null
  } finally {
    try { reader.releaseLock() } catch { /* already released/cancelled */ }
  }
  if (total === 0) return null
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength }
  try {
    return JSON.parse(new TextDecoder().decode(merged)) as unknown
  } catch {
    return null
  }
}

function apiUrl() {
  // Server-only. Normalised so a configured trailing "/api" or slashes do
  // not 404 every root backend route. The configured value is never echoed.
  const value = normalizeBackendBaseUrl(process.env.GRITGRID_AI_API_URL)
  if (!value) throw new BackendConfigError("GRITGRID_AI_API_URL is not configured or is invalid")
  if (!backendBaseUrlAllowedForEnv(value, process.env.NODE_ENV)) {
    throw new BackendConfigError(
      "GRITGRID_AI_API_URL must be an HTTPS public backend origin in production",
    )
  }
  return value
}

/** Positive 2xx shape every endpoint must return (Astra R225 P2). */
export type AiResponseShape = "object" | "array"

/**
 * The single browser JSON path to the same-origin proxy. Every
 * consumer must go through this (via `aiClient` wrappers) — no
 * ad-hoc `fetch("/api/ai/...")` in components: the deleted
 * ai-workforce `requestAi` returned null/scalar payloads on any
 * `response.ok` with no redirect rejection, timeout or body bound,
 * so an auth redirect to a 200 page or a truncated body read as a
 * successful mutation. Here a 2xx is success only when the body is
 * bounded, parses, and positively matches the expected shape
 * (non-null plain object, or array for list endpoints); scalar /
 * null / invalid / wrong-shape 2xx is outcome-unknown for a
 * mutation and unavailable for a read, never a typed success.
 * Redirects are rejected (`redirect: "error"`), 304 is a contract
 * violation, and 204/205 are definitive no-content successes that
 * hand back an empty object/array, never a typed null.
 */
export async function requestAiJson<T>(
  path: string,
  init: RequestInit = {},
  timeoutMs: number = REQUEST_TIMEOUT_MS,
  expect: AiResponseShape = "object",
): Promise<T> {
  if (init.signal?.aborted || !timeoutBudgetValid(timeoutMs)) {
    // Never sent: definitively not persisted, so 408 pre-send — not
    // outcome-unknown and not a safe-retry invitation either (R89).
    // Checked before linking/timer/headers so no listener or timer
    // exists yet to leak, and an absurd budget never reaches
    // setTimeout's overflow clamp.
    throw new AiApiError(
      init.signal?.aborted
        ? "Request was aborted before sending"
        : "Request was not sent: invalid timeout budget",
      408,
      false,
    )
  }
  const controller = new AbortController()
  const unlinkCaller = linkCallerSignal(controller, init.signal)
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    timeout = setTimeout(() => controller.abort(), timeoutMs)
    // Headers construction is inside the cleanup scope: a throw here
    // (invalid header name/value) must still unlink + clear the timer.
    const headers = new Headers(init.headers)
    headers.set("Accept", "application/json")
    if (init.body) headers.set("Content-Type", "application/json")
    // No credentials in browser code: the server-side proxy attaches the
    // backend token. (A non-NEXT_PUBLIC_ env var is never exposed here.)
    try {
    const response = await raceFetch(fetch(`/api/ai${path}`, {
      ...init,
      headers,
      cache: "no-store",
      // Never replay a mutation body to a redirect target.
      redirect: "error",
      signal: controller.signal,
    }), controller.signal)
    const mutation = (init.method ?? "GET").toUpperCase() !== "GET"
    if (response.status === 304 || response.status === 204 || response.status === 205) {
      // Body is never read on these paths: cancel it (bounded,
      // fire-and-forget so a hung cancel cannot delay the definitive
      // status) instead of abandoning the stream.
      if (response.body) void cancelBounded(() => response.body!.cancel())
    }
    if (response.status === 304) {
      // 304 pinned (GPT 8276803082): this client never sends
      // conditional headers (cache: no-store), so a 304 is a
      // contract violation, never a success — mutation outcome
      // unknown, read unavailable.
      throw new AiApiError(
        mutation
          ? "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly"
          : "AI Workforce backend is unavailable",
        mutation ? 504 : 502,
        mutation,
      )
    }
    if (response.status === 204 || response.status === 205) {
      // Definitive no-content success: never parse a body, never throw,
      // and never hand callers a typed null (or an object where a list
      // was expected). Callers refresh state.
      return (expect === "array" ? [] : {}) as T
    }
    // Hard body deadline (R89): a stalled body that ignores the abort
    // signal must not hang past the timeout; the reader we own is
    // actually cancelled (bounded), unlike a json()-locked stream.
    const payload: unknown = await readJsonPayload(
      response,
      controller.signal,
      mutation ? PROXY_MUTATION_RESPONSE_MAX_BYTES : PROXY_READ_RESPONSE_MAX_BYTES,
    )
    if (!response.ok) {
      // Any post-forward mutation 5xx or upstream 408/429 (which may
      // follow persistence; Astra 8276089174, 429 review 6582266082 —
      // no proven pre-side-effect contract) is outcome-unknown
      // regardless of
      // an upstream detail (incl. empty detail): the backend may have
      // persisted before failing (Astra 8275897925 P1). The one
      // exception is an explicitly pre-forward proxy failure (config
      // 503 etc.), which was never forwarded and keeps its diagnostic.
      const preForward = response.headers.get("X-Workbench-Pre-Forward") !== null
      const outcomeUnknown =
        mutation && (response.status >= 500 || response.status === 408 || response.status === 429) && !preForward
      // Pre-forward means never forwarded (Astra 8278117487 P2-1): an
      // empty/missing detail there must NOT synthesise the canonical
      // outcome-unknown message while keeping a retryable 429/408/5xx
      // status — message and status must agree. It gets the generic
      // diagnostic at its original status instead.
      const detail = outcomeUnknown
        ? "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly"
        : payload && typeof payload === "object" && "detail" in payload
            && typeof payload.detail === "string" && payload.detail.trim() !== ""
          ? payload.detail
          : `AI backend returned ${response.status}`
      // Synthesised outcome-unknown carries 504, never the upstream
      // 429/408: a status-only classifier must not re-read it as a
      // safe wait-and-retry (Astra review 6582378988 P2-2).
      const retryAfter = !mutation && response.status === 429
        ? clampedRetryAfterSeconds(response.headers.get("Retry-After"))
        : null
      throw new AiApiError(
        retryAfter !== null ? `${detail} (retry after ${retryAfter}s)` : detail,
        outcomeUnknown ? 504 : response.status,
        outcomeUnknown,
      )
    }
    const shapeOk = expect === "array"
      ? Array.isArray(payload)
      : payload !== null && typeof payload === "object" && !Array.isArray(payload)
    if (!shapeOk) {
      // Invalid/empty/null/scalar JSON on a 2xx — or the wrong
      // container (array where an object record was expected, object
      // where a list was expected) — is not a typed success: a bare
      // string/number/boolean must never be cast to T, and a list
      // consumer must never receive a record it will crash on (or
      // vice versa). A mutation may already be persisted, so it is
      // outcome-unknown; a read is simply unavailable.
      // (204/205 handled above.)
      throw new AiApiError(
        mutation
          ? "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly"
          : "AI Workforce backend is unavailable",
        mutation ? 504 : 502,
        mutation,
      )
    }
    return payload as T
  } catch (error) {
    if (error instanceof AiApiError) throw error
    if (error instanceof Error && error.name === "AbortError") {
      const mutation = (init.method ?? "GET").toUpperCase() !== "GET"
      throw new AiApiError(
        mutation
          ? "AI Workforce backend timed out; the outcome is unknown — check the persisted state before retrying, do not resubmit blindly"
          : "AI Workforce backend timed out",
        504,
        mutation,
      )
    }
    const mutation = (init.method ?? "GET").toUpperCase() !== "GET"
    throw new AiApiError(
      mutation
        ? "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly"
        : "AI Workforce backend is unavailable",
      0,
      mutation,
    )
  }
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
    unlinkCaller()
  }
}

// Agent detail records change rarely; refetching all of them on every
// 20s dashboard refresh multiplied backend load (12 agents = 12 extra
// upstream calls per tick) and contributed to intermittent timeouts.
const AGENT_DETAIL_TTL_MS = 5 * 60_000
const agentDetailCache = new Map<string, { at: number; detail: Omit<AgentSummary, "available"> }>()

/**
 * Query-limit ceiling (proxy allowlist rejects limit > 100): clamp
 * client-side too so no caller can emit an out-of-contract query.
 * Non-finite/non-positive input falls back to the ceiling default.
 */
function clampedQueryLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) return 100
  return Math.min(100, Math.max(1, Math.floor(limit)))
}


/**
 * Identifying-field validation (Astra #54 P2): container shape alone
 * let `{}` / `{error:…}` / a synthesised 204 `{}` read as a created
 * task, decided approval or saved memory. Mutation wrappers now
 * require the record's identifying fields; anything else is
 * outcome-unknown (the mutation may have persisted), never success.
 * List reads require every element to be a plain object.
 */
const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v)
const nonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim() !== ""
const finiteId = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)

function requireMutationRecord<T>(payload: T, ok: (rec: Record<string, unknown>) => boolean): T {
  if (!isRecord(payload) || !ok(payload)) {
    throw new AiApiError(
      "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly",
      504,
      true,
    )
  }
  return payload
}

async function requestAiList<T>(path: string): Promise<T[]> {
  const payload = await requestAiJson<unknown[]>(path, {}, REQUEST_TIMEOUT_MS, "array")
  if (payload.some((item) => !isRecord(item))) {
    throw new AiApiError("AI Workforce backend is unavailable", 502, false)
  }
  return payload as T[]
}

const taskRecordOk = (rec: Record<string, unknown>) =>
  (finiteId(rec.id) || nonEmptyString(rec.task_id)) && nonEmptyString(rec.status)
const objectiveRecordOk = (rec: Record<string, unknown>) =>
  nonEmptyString(rec.status) || nonEmptyString(rec.workflow_id)
  || nonEmptyString(rec.run_id) || finiteId(rec.run_id)

export const aiClient = {
  getHealth: () => requestAiJson<AiHealth>("/health"),
  getAgents: async () => {
    const payload = await requestAiJson<{ agents: AgentSummary[] }>("/agents")
    if (!Array.isArray(payload.agents)
      || payload.agents.some((agent) => agent === null || typeof agent !== "object"
        || Array.isArray(agent) || typeof agent.name !== "string" || agent.name.trim() === "")) {
      // Positive shape: a 200 object without a well-formed agents
      // list is a contract violation, not an empty registry.
      throw new AiApiError("AI Workforce backend is unavailable", 502, false)
    }
    const { agents } = payload
    return Promise.all(
      agents.map(async (agent) => {
        try {
          const cached = agentDetailCache.get(agent.name)
          const detail =
            cached && Date.now() - cached.at < AGENT_DETAIL_TTL_MS
              ? cached.detail
              : await requestAiJson<Omit<AgentSummary, "available">>(
                  `/agents/${encodeURIComponent(agent.name)}`,
                ).then((fresh) => {
                  // A detail record that does not name this agent
                  // (incl. a synthesised 204 {}) is never cached or
                  // merged over the list record.
                  if (!isRecord(fresh) || fresh.name !== agent.name) {
                    throw new AiApiError("AI Workforce backend is unavailable", 502, false)
                  }
                  agentDetailCache.set(agent.name, { at: Date.now(), detail: fresh })
                  return fresh
                })
          return {
            ...agent,
            ...detail,
            capabilities: detail.capabilities?.length ? detail.capabilities : agent.capabilities,
          }
        } catch {
          return agent
        }
      }),
    )
  },
  getWorkforceStatus: () => requestAiJson<WorkforceStatus>("/workforce/status"),
  // B4: canonical contract is GET /workforce/status; there is no
  // /workforce/metrics backend route. Its payload carries the dashboard
  // metrics (pending_approvals, artifact_count, task counts).
  getArtifacts: () => requestAiList<ArtifactRecord>("/artifacts"),
  getArtifact: (artifactId: string) =>
    requestAiJson<ArtifactRecord>(`/artifacts/${encodeURIComponent(artifactId)}`),
  getProviders: () => requestAiJson<ProviderCatalog>("/providers"),
  createTask: async (input: TaskCreateInput) =>
    requireMutationRecord(
      await requestAiJson<TaskRecord>("/tasks", { method: "POST", body: JSON.stringify(input) }, MUTATION_REQUEST_TIMEOUT_MS),
      taskRecordOk,
    ),
  getTasks: (status?: string) =>
    requestAiList<TaskRecord>(status ? `/tasks?status=${encodeURIComponent(status)}` : "/tasks"),
  getTask: (taskId: string | number) => requestAiJson<TaskRecord>(`/tasks/${encodeURIComponent(taskId)}`),
  executeTask: async (taskId: string | number) =>
    requireMutationRecord(
      await requestAiJson<TaskRecord>(`/tasks/${encodeURIComponent(taskId)}/execute`, { method: "POST" }, MUTATION_REQUEST_TIMEOUT_MS),
      taskRecordOk,
    ),
  cancelTask: async (taskId: string | number) =>
    requireMutationRecord(
      await requestAiJson<TaskRecord>(`/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST" }, MUTATION_REQUEST_TIMEOUT_MS),
      taskRecordOk,
    ),
  getRuns: (limit = 100) => requestAiList<RunRecord>(`/runs?limit=${clampedQueryLimit(limit)}`),
  getEvents: (limit = 100) => requestAiList<EventRecord>(`/events?limit=${clampedQueryLimit(limit)}`),
  getMemory: (query?: string) =>
    requestAiList<MemoryRecord>(query ? `/memory?query=${encodeURIComponent(query)}` : "/memory"),
  createMemory: async (input: MemoryCreateInput) =>
    requireMutationRecord(
      await requestAiJson<MemoryRecord>("/memory", { method: "POST", body: JSON.stringify(input) }, MUTATION_REQUEST_TIMEOUT_MS),
      (rec) => finiteId(rec.id) && rec.memory_key === input.memory_key,
    ),
  updateMemory: async (memoryId: number, input: MemoryUpdateInput) =>
    requireMutationRecord(
      await requestAiJson<MemoryRecord>(`/memory/${memoryId}`, { method: "PUT", body: JSON.stringify(input) }, MUTATION_REQUEST_TIMEOUT_MS),
      (rec) => rec.id === memoryId && nonEmptyString(rec.memory_key),
    ),
  deleteMemory: async (memoryId: number) =>
    requireMutationRecord(
      await requestAiJson<{ deleted: boolean; id: number }>(`/memory/${memoryId}`, { method: "DELETE" }, MUTATION_REQUEST_TIMEOUT_MS),
      (rec) => rec.deleted === true && rec.id === memoryId,
    ),
  getApprovals: (status?: "pending" | "approved" | "rejected") =>
    requestAiList<ApprovalRecord>(status ? `/approvals?status=${status}` : "/approvals"),
  decideApproval: async (approvalId: number, decision: "approve" | "reject") =>
    requireMutationRecord(
      await requestAiJson<ApprovalDecision>(`/approvals/${approvalId}/${decision}`, { method: "POST" }, MUTATION_REQUEST_TIMEOUT_MS),
      (rec) => rec.id === approvalId && nonEmptyString(rec.status),
    ),
  // Plan + execute: POST /orchestrator/run {objective}.
  runObjective: async (objective: string) =>
    requireMutationRecord(await requestAiJson<ObjectiveResult>(
      "/orchestrator/run",
      { method: "POST", body: JSON.stringify({ objective }) },
      MUTATION_REQUEST_TIMEOUT_MS,
    ), objectiveRecordOk),
  // Resume a persisted workflow: POST /orchestrator/workflows/{id}/resume.
  resumeWorkflow: async (workflowId: string) =>
    requireMutationRecord(await requestAiJson<CEOTaskResponse>(
      `/orchestrator/workflows/${encodeURIComponent(workflowId)}/resume`,
      { method: "POST" },
      MUTATION_REQUEST_TIMEOUT_MS,
    ), objectiveRecordOk),
  // Plan only: POST /api/agents/ceo/tasks {goal} (proxied as agents/ceo/tasks).
  createCeoTask: async (input: CEOTaskRequest) =>
    requireMutationRecord(await requestAiJson<CEOTaskResponse>(
      "/agents/ceo/tasks",
      { method: "POST", body: JSON.stringify(input) },
      MUTATION_REQUEST_TIMEOUT_MS,
    ), objectiveRecordOk),
}

/**
 * Server-only upstream call. `tokenKind` is decided by the proxy route from
 * the exact method/path: the approver credential is used solely for
 * approval-decision POSTs and never falls back to the general token.
 */
export async function proxyAiRequest(
  path: string,
  init: RequestInit = {},
  tokenKind: BackendTokenKind = "general",
  timeoutMs: number = UPSTREAM_TIMEOUT_MS,
): Promise<Response> {
  if (init.signal?.aborted || !timeoutBudgetValid(timeoutMs)) {
    // Already-aborted caller / expired-or-invalid-or-absurd budget
    // (R89): never forward, and never report outcome-unknown for a
    // request that definitively never reached the backend. Checked
    // before linking/timer/headers so nothing exists yet to leak and
    // an absurd budget never reaches setTimeout's overflow clamp.
    throw new BackendAbortedBeforeForwardError(
      init.signal?.aborted
        ? "Request was aborted before forwarding"
        : "Request was not forwarded: invalid timeout budget",
    )
  }
  const controller = new AbortController()
  const unlinkCaller = linkCallerSignal(controller, init.signal)
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
  timeout = setTimeout(() => controller.abort(), timeoutMs)
  // Everything from here to the fetch — Headers construction, token
  // selection, equal-token check — is inside the cleanup scope: any
  // throw still unlinks the caller listener and clears the timer.
  const headers = new Headers(init.headers)
  headers.set("Accept", "application/json")
  if (init.body) headers.set("Content-Type", "application/json")
  const token =
    tokenKind === "none"
      ? undefined
      : tokenKind === "approver"
        ? process.env.GRITGRID_AI_APPROVER_TOKEN?.trim()
        : process.env.GRITGRID_AI_API_TOKEN?.trim()
  if (tokenKind === "approver" && !token) {
    throw new BackendConfigError(
      "GRITGRID_AI_APPROVER_TOKEN is not configured; approval decisions are unavailable",
    )
  }
  if (tokenKind === "general" && !token && process.env.NODE_ENV === "production") {
    // Fail closed before forwarding: in production a missing general
    // token must surface as a named Workbench config error, never as an
    // unauthenticated upstream request (which misreports as a backend
    // auth failure). Tokenless local development stays allowed, and
    // public GET health uses tokenKind "none", so it is exempt.
    throw new BackendConfigError(
      "GRITGRID_AI_API_TOKEN is not configured; protected backend requests are unavailable",
    )
  }
  if (tokenKind !== "none") {
    const general = process.env.GRITGRID_AI_API_TOKEN?.trim()
    const approver = process.env.GRITGRID_AI_APPROVER_TOKEN?.trim()
    if (general && approver && general === approver) {
      // Equal general/approver credentials collapse the principal
      // separation approval decisions rely on: fail closed.
      throw new BackendConfigError(
        "GRITGRID_AI_API_TOKEN and GRITGRID_AI_APPROVER_TOKEN must be distinct; protected backend requests are unavailable",
      )
    }
  }
  if (token) headers.set("Authorization", `Bearer ${token}`)

  const mutation = (init.method ?? "GET").toUpperCase() !== "GET"
  try {
    const response = await raceFetch(fetch(`${apiUrl()}${path}`, {
      ...init,
      headers,
      cache: "no-store",
      // Never replay Authorization/approver credentials or a mutation
      // body to a redirect target.
      redirect: "error",
      signal: controller.signal,
    }), controller.signal)
    // Response-body reading stays inside the abort/deadline window and
    // is size-bounded; only status + content-type survive (never
    // upstream Set-Cookie/Location or other headers).
    const limit = mutation
      ? PROXY_MUTATION_RESPONSE_MAX_BYTES
      : PROXY_READ_RESPONSE_MAX_BYTES
    // Status-preserving reconstruction (GPT P2 on gritgrid-workbench
    // #46, server-leg counterpart of Astra R130): once the upstream
    // status is known, a body that cannot be read (getReader throws,
    // stream read error, oversize) must not collapse a definite
    // 401/409 or a read 429+Retry-After into outcome-unknown /
    // unreachable. The body is discarded (empty JSON body) and the
    // route's established malformed-body rules decide from the
    // preserved status: post-forward mutation 5xx/408/429 and
    // malformed 2xx stay outcome-unknown, 401 stays the definite
    // backend-auth diagnostic, read 429 keeps its clamped
    // Retry-After. Only an actual deadline/caller abort already in
    // effect when the read failed follows the timeout/ambiguity
    // path. Upstream headers are never copied beyond content-type
    // and clamped 429 Retry-After — in particular an upstream
    // X-Workbench-Pre-Forward marker is dropped, so a forwarded
    // response cannot spoof pre-forward; genuine pre-forward
    // markers are route-generated and never pass through here.
    // Body is Uint8Array<ArrayBuffer> (the only non-null caller passes
    // the freshly allocated `merged` below): the wider
    // Uint8Array<ArrayBufferLike> is not a BodyInit (TS2345, GPT
    // review of gritgrid-workbench #47), since a SharedArrayBuffer-
    // backed view cannot be a fetch body.
    const preservedResponse = (body: Uint8Array<ArrayBuffer> | null): Response => {
      if (response.status === 204 || response.status === 205 || response.status === 304) {
        // Null-body statuses: constructing a Response with any body
        // (even empty) throws, which used to turn a definitive
        // 204/205 into a mutation outcome-unknown. Preserve status,
        // drop body.
        return new Response(null, {
          status: response.status,
          headers: {
            "Content-Type": response.headers.get("Content-Type") ?? "application/json",
          },
        })
      }
      const retryAfter = response.status === 429
        ? clampedRetryAfterSeconds(response.headers.get("Retry-After"))
        : null
      return new Response(body, {
        status: response.status,
        headers: {
          "Content-Type": body === null
            ? "application/json"
            : response.headers.get("Content-Type") ?? "application/json",
          // Only a clamped numeric Retry-After on 429 survives
          // reconstruction (Astra 6582378988 P2-1/P2-3); every other
          // upstream header (Set-Cookie/Location/...) is still dropped.
          ...(retryAfter !== null ? { "Retry-After": String(retryAfter) } : {}),
        },
      })
    }
    const declared = Number(response.headers.get("content-length") ?? "")
    if (Number.isFinite(declared) && declared > limit) {
      const abortedAtFailure = controller.signal.aborted
      if (response.body) await cancelBounded(() => response.body!.cancel())
      if (abortedAtFailure) throw new DOMException("aborted", "AbortError")
      return preservedResponse(null)
    }
    const chunks: Uint8Array[] = []
    let total = 0
    if (response.body) {
      let reader: ReadableStreamDefaultReader<Uint8Array>
      try {
        reader = response.body.getReader()
      } catch (error) {
        if (controller.signal.aborted) throw error
        return preservedResponse(null)
      }
      try {
        for (;;) {
          // Hard body deadline (R89): race the abort event so a
          // stalled body that ignores the signal cannot hang past
          // timeoutMs, and actually call cancel (bounded) instead of
          // abandoning it.
          let chunk: ReadableStreamReadResult<Uint8Array>
          try {
            chunk = await raceAbort(reader.read(), controller.signal)
          } catch (error) {
            // Capture before the bounded cancel await (abort race):
            // only an abort already in effect at failure rethrows.
            const abortedAtFailure = controller.signal.aborted
            await cancelBounded(() => reader.cancel())
            if (abortedAtFailure) throw error
            return preservedResponse(null)
          }
          const { done, value } = chunk
          if (done) break
          total += value.byteLength
          if (total > limit) {
            const abortedAtFailure = controller.signal.aborted
            await cancelBounded(() => reader.cancel())
            if (abortedAtFailure) throw new DOMException("aborted", "AbortError")
            return preservedResponse(null)
          }
          chunks.push(value)
        }
      } finally {
        try { reader.releaseLock() } catch { /* already released/cancelled */ }
      }
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength }
    return preservedResponse(merged)
  } catch (error) {
    if (error instanceof BackendConfigError) throw error
    if (error instanceof BackendAbortedBeforeForwardError) throw error
    if (error instanceof BackendOutcomeUnknownError) throw error
    if (error instanceof BackendUnreachableError) throw error
    if (error instanceof Error && error.name === "AbortError") {
      throw mutation ? new BackendOutcomeUnknownError() : new BackendTimeoutError()
    }
    // Redirect/network failure after forwarding a mutation is ambiguous.
    throw mutation ? new BackendOutcomeUnknownError() : new BackendUnreachableError()
  }
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
    unlinkCaller()
  }
}