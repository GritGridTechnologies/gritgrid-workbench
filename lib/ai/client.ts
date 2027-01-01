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
  normalizeBackendBaseUrl,
  PROXY_MUTATION_RESPONSE_MAX_BYTES,
  PROXY_READ_RESPONSE_MAX_BYTES,
  type BackendTokenKind,
} from "../workbench-helpers.ts"

// The browser talks only to the same-origin proxy; its timeout must exceed
// the proxy's upstream timeout so the proxy diagnostic is not lost.
const REQUEST_TIMEOUT_MS = 35_000
const UPSTREAM_TIMEOUT_MS = 25_000
// CEO plan/execute can legitimately run longer than a read; a 12s
// upstream abort left the UI "Submitting goal" then failed a request
// the backend may still have persisted (duplicate on retry).
const MUTATION_REQUEST_TIMEOUT_MS = 75_000
export const MUTATION_UPSTREAM_TIMEOUT_MS = 60_000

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

export class AiApiError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = "AiApiError"
    this.status = status
  }
}

/** Clamped delta-seconds Retry-After (1-300s), or null if absent/invalid. */
export function clampedRetryAfterSeconds(value: string | null): number | null {
  if (value === null || !/^\d{1,6}$/.test(value.trim())) return null
  return Math.min(300, Math.max(1, Number(value.trim())))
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

async function request<T>(
  path: string,
  init: RequestInit = {},
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  const headers = new Headers(init.headers)
  headers.set("Accept", "application/json")
  if (init.body) headers.set("Content-Type", "application/json")
  // No credentials in browser code: the server-side proxy attaches the
  // backend token. (A non-NEXT_PUBLIC_ env var is never exposed here.)
  try {
    const response = await fetch(`/api/ai${path}`, {
      ...init,
      headers,
      cache: "no-store",
      // Never replay a mutation body to a redirect target.
      redirect: "error",
      signal: controller.signal,
    })
    const mutation = (init.method ?? "GET").toUpperCase() !== "GET"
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
      )
    }
    if (response.status === 204 || response.status === 205) {
      // Definitive no-content success: never parse a body, never throw,
      // and never hand callers a typed null. Callers refresh state.
      return {} as T
    }
    const payload = await response.json().catch(() => null)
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
      const detail =
        mutation && (response.status >= 500 || response.status === 408 || response.status === 429) && !preForward
          ? "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly"
          : payload && typeof payload === "object" && "detail" in payload && String(payload.detail).trim() !== ""
            ? String(payload.detail)
            : mutation && (response.status >= 500 || response.status === 408 || response.status === 429)
              ? "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly"
              : `AI backend returned ${response.status}`
      const outcomeUnknown =
        mutation && (response.status >= 500 || response.status === 408 || response.status === 429) && !preForward
      // Synthesised outcome-unknown carries 504, never the upstream
      // 429/408: a status-only classifier must not re-read it as a
      // safe wait-and-retry (Astra review 6582378988 P2-2).
      const retryAfter = !mutation && response.status === 429
        ? clampedRetryAfterSeconds(response.headers.get("Retry-After"))
        : null
      throw new AiApiError(
        retryAfter !== null ? `${detail} (retry after ${retryAfter}s)` : detail,
        outcomeUnknown ? 504 : response.status,
      )
    }
    if (payload === null || typeof payload !== "object") {
      // Invalid/empty/null/scalar JSON on a 2xx is not a typed
      // success (every endpoint returns an object or array; a bare
      // string/number/boolean must never be cast to T): a
      // mutation may already be persisted, so it is outcome-unknown;
      // a read is simply unavailable. (204/205 handled above.)
      throw new AiApiError(
        mutation
          ? "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly"
          : "AI Workforce backend is unavailable",
        mutation ? 504 : 502,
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
      )
    }
    const mutation = (init.method ?? "GET").toUpperCase() !== "GET"
    throw new AiApiError(
      mutation
        ? "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly"
        : "AI Workforce backend is unavailable",
      0,
    )
  } finally {
    clearTimeout(timeout)
  }
}

// Agent detail records change rarely; refetching all of them on every
// 20s dashboard refresh multiplied backend load (12 agents = 12 extra
// upstream calls per tick) and contributed to intermittent timeouts.
const AGENT_DETAIL_TTL_MS = 5 * 60_000
const agentDetailCache = new Map<string, { at: number; detail: Omit<AgentSummary, "available"> }>()

export const aiClient = {
  getHealth: () => request<AiHealth>("/health"),
  getAgents: async () => {
    const { agents } = await request<{ agents: AgentSummary[] }>("/agents")
    return Promise.all(
      agents.map(async (agent) => {
        try {
          const cached = agentDetailCache.get(agent.name)
          const detail =
            cached && Date.now() - cached.at < AGENT_DETAIL_TTL_MS
              ? cached.detail
              : await request<Omit<AgentSummary, "available">>(
                  `/agents/${encodeURIComponent(agent.name)}`,
                ).then((fresh) => {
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
  getWorkforceStatus: () => request<WorkforceStatus>("/workforce/status"),
  // B4: canonical contract is GET /workforce/status; there is no
  // /workforce/metrics backend route. Its payload carries the dashboard
  // metrics (pending_approvals, artifact_count, task counts).
  getArtifacts: () => request<ArtifactRecord[]>("/artifacts"),
  getArtifact: (artifactId: string) =>
    request<ArtifactRecord>(`/artifacts/${encodeURIComponent(artifactId)}`),
  getProviders: () => request<ProviderCatalog>("/providers"),
  createTask: (input: TaskCreateInput) =>
    request<TaskRecord>("/tasks", { method: "POST", body: JSON.stringify(input) }, MUTATION_REQUEST_TIMEOUT_MS),
  getTasks: (status?: string) =>
    request<TaskRecord[]>(status ? `/tasks?status=${encodeURIComponent(status)}` : "/tasks"),
  getTask: (taskId: string | number) => request<TaskRecord>(`/tasks/${encodeURIComponent(taskId)}`),
  executeTask: (taskId: string | number) =>
    request<TaskRecord>(`/tasks/${encodeURIComponent(taskId)}/execute`, { method: "POST" }, MUTATION_REQUEST_TIMEOUT_MS),
  cancelTask: (taskId: string | number) =>
    request<TaskRecord>(`/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST" }, MUTATION_REQUEST_TIMEOUT_MS),
  getRuns: (limit = 100) => request<RunRecord[]>(`/runs?limit=${limit}`),
  getEvents: (limit = 100) => request<EventRecord[]>(`/events?limit=${limit}`),
  getMemory: (query?: string) =>
    request<MemoryRecord[]>(query ? `/memory?query=${encodeURIComponent(query)}` : "/memory"),
  createMemory: (input: MemoryCreateInput) =>
    request<MemoryRecord>("/memory", { method: "POST", body: JSON.stringify(input) }, MUTATION_REQUEST_TIMEOUT_MS),
  updateMemory: (memoryId: number, input: MemoryUpdateInput) =>
    request<MemoryRecord>(`/memory/${memoryId}`, { method: "PUT", body: JSON.stringify(input) }, MUTATION_REQUEST_TIMEOUT_MS),
  deleteMemory: (memoryId: number) =>
    request<{ deleted: boolean; id: number }>(`/memory/${memoryId}`, { method: "DELETE" }, MUTATION_REQUEST_TIMEOUT_MS),
  getApprovals: (status?: "pending" | "approved" | "rejected") =>
    request<ApprovalRecord[]>(status ? `/approvals?status=${status}` : "/approvals"),
  decideApproval: (approvalId: number, decision: "approve" | "reject") =>
    request<ApprovalDecision>(`/approvals/${approvalId}/${decision}`, { method: "POST" }, MUTATION_REQUEST_TIMEOUT_MS),
  // Plan + execute: POST /orchestrator/run {objective}.
  runObjective: (objective: string) =>
    request<ObjectiveResult>(
      "/orchestrator/run",
      { method: "POST", body: JSON.stringify({ objective }) },
      MUTATION_REQUEST_TIMEOUT_MS,
    ),
  // Resume a persisted workflow: POST /orchestrator/workflows/{id}/resume.
  resumeWorkflow: (workflowId: string) =>
    request<CEOTaskResponse>(
      `/orchestrator/workflows/${encodeURIComponent(workflowId)}/resume`,
      { method: "POST" },
      MUTATION_REQUEST_TIMEOUT_MS,
    ),
  // Plan only: POST /api/agents/ceo/tasks {goal} (proxied as agents/ceo/tasks).
  createCeoTask: (input: CEOTaskRequest) =>
    request<CEOTaskResponse>(
      "/agents/ceo/tasks",
      { method: "POST", body: JSON.stringify(input) },
      MUTATION_REQUEST_TIMEOUT_MS,
    ),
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
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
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
    clearTimeout(timeout)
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
    clearTimeout(timeout)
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
      clearTimeout(timeout)
      throw new BackendConfigError(
        "GRITGRID_AI_API_TOKEN and GRITGRID_AI_APPROVER_TOKEN must be distinct; protected backend requests are unavailable",
      )
    }
  }
  if (token) headers.set("Authorization", `Bearer ${token}`)

  const mutation = (init.method ?? "GET").toUpperCase() !== "GET"
  try {
    const response = await fetch(`${apiUrl()}${path}`, {
      ...init,
      headers,
      cache: "no-store",
      // Never replay Authorization/approver credentials or a mutation
      // body to a redirect target.
      redirect: "error",
      signal: controller.signal,
    })
    // Response-body reading stays inside the abort/deadline window and
    // is size-bounded; only status + content-type survive (never
    // upstream Set-Cookie/Location or other headers).
    const limit = mutation
      ? PROXY_MUTATION_RESPONSE_MAX_BYTES
      : PROXY_READ_RESPONSE_MAX_BYTES
    const declared = Number(response.headers.get("content-length") ?? "")
    if (Number.isFinite(declared) && declared > limit) {
      if (response.body) await cancelBounded(() => response.body!.cancel())
      throw mutation ? new BackendOutcomeUnknownError() : new BackendUnreachableError()
    }
    const chunks: Uint8Array[] = []
    let total = 0
    if (response.body) {
      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > limit) {
          await cancelBounded(() => reader.cancel())
          throw mutation ? new BackendOutcomeUnknownError() : new BackendUnreachableError()
        }
        chunks.push(value)
      }
    }
    if (response.status === 204 || response.status === 205 || response.status === 304) {
      // Null-body statuses: constructing a Response with any body
      // (even empty) throws, which used to turn a definitive 204/205
      // into a mutation outcome-unknown. Preserve status, drop body.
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
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength }
    return new Response(merged, {
      status: response.status,
      headers: {
        "Content-Type": response.headers.get("Content-Type") ?? "application/json",
        // Only a clamped numeric Retry-After on 429 survives
        // reconstruction (Astra 6582378988 P2-1/P2-3); every other
        // upstream header (Set-Cookie/Location/...) is still dropped.
        ...(retryAfter !== null ? { "Retry-After": String(retryAfter) } : {}),
      },
    })
  } catch (error) {
    if (error instanceof BackendConfigError) throw error
    if (error instanceof BackendOutcomeUnknownError) throw error
    if (error instanceof BackendUnreachableError) throw error
    if (error instanceof Error && error.name === "AbortError") {
      throw mutation ? new BackendOutcomeUnknownError() : new BackendTimeoutError()
    }
    // Redirect/network failure after forwarding a mutation is ambiguous.
    throw mutation ? new BackendOutcomeUnknownError() : new BackendUnreachableError()
  } finally {
    clearTimeout(timeout)
  }
}