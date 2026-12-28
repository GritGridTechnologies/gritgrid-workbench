/**
 * Typed client for the workflow event contract (gritgrid-ai PR #66).
 *
 * PROPOSED proxy paths only (exact-path, OWNER-only server-side); these
 * are proposals, not an agreed or activated backend endpoint:
 *   GET /api/ai/orchestrator/workflows/{workflow_id}/events?after_seq=N&limit=M
 *   GET /api/ai/orchestrator/workflows/{workflow_id}/events/snapshot
 * #66 is a repository event-store/playback contract, not a live API: it
 * supplies no activated HTTP route or emission, so a 404 is surfaced
 * truthfully as "unavailable" — never as empty data, and no events are
 * ever invented client-side. Fetch is injectable.
 */
import {
  parseWorkflowDelta, parseWorkflowSnapshot,
  type WorkflowDelta, type WorkflowSnapshot,
} from "./workflow-events.ts"

export type EventsFetch = (
  input: string,
  init: { method: string; headers: Record<string, string>; cache: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>

export class WorkflowEventsError extends Error {
  readonly status: number
  readonly kind: "validation" | "auth" | "forbidden" | "unavailable" | "contract" | "backend"
  constructor(kind: WorkflowEventsError["kind"], status: number, message: string) {
    super(message); this.name = "WorkflowEventsError"; this.kind = kind; this.status = status
  }
}

const WORKFLOW_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
export function workflowEventsPath(workflowId: string, afterSeq = 0, limit = 100): string | null {
  if (!WORKFLOW_ID.test(workflowId)) return null
  if (!Number.isInteger(afterSeq) || afterSeq < 0) return null
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) return null
  return `/api/ai/orchestrator/workflows/${encodeURIComponent(workflowId)}/events?after_seq=${afterSeq}&limit=${limit}`
}
export function workflowSnapshotPath(workflowId: string): string | null {
  if (!WORKFLOW_ID.test(workflowId)) return null
  return `/api/ai/orchestrator/workflows/${encodeURIComponent(workflowId)}/events/snapshot`
}

async function getJson(path: string, fetchImpl?: EventsFetch): Promise<unknown> {
  const impl = fetchImpl ?? (globalThis.fetch as unknown as EventsFetch | undefined)
  if (!impl) throw new WorkflowEventsError("unavailable", 0, "Workflow events are unavailable in this environment.")
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 20_000)
  try {
    const res = await impl(path, {
      method: "GET", headers: { Accept: "application/json" },
      cache: "no-store", signal: controller.signal,
    })
    const payload: unknown = await res.json().catch(() => null)
    if (!res.ok) {
      if (res.status === 401) throw new WorkflowEventsError("auth", 401, "Your session has expired. Sign in again.")
      if (res.status === 403) throw new WorkflowEventsError("forbidden", 403, "Live workflow events are restricted to the owner.")
      if (res.status === 404) throw new WorkflowEventsError("unavailable", 404,
        "Workflow event source unavailable: gritgrid-ai PR #66 is a repository playback contract, not a live API, and no backend event route is activated yet. No events are shown rather than simulated ones.")
      throw new WorkflowEventsError("backend", res.status, `Workflow events request failed (backend ${res.status}).`)
    }
    return payload
  } catch (error) {
    if (error instanceof WorkflowEventsError) throw error
    throw new WorkflowEventsError("unavailable", 0, "Workflow event source unavailable. No events are shown rather than simulated ones.")
  } finally { clearTimeout(timeout) }
}

export async function fetchWorkflowDelta(
  workflowId: string, afterSeq = 0, limit = 100,
  options: { fetchImpl?: EventsFetch } = {},
): Promise<WorkflowDelta> {
  const path = workflowEventsPath(workflowId, afterSeq, limit)
  if (!path) throw new WorkflowEventsError("validation", 0, "Enter a valid workflow ID.")
  const parsed = parseWorkflowDelta(await getJson(path, options.fetchImpl))
  if (!parsed || parsed.workflow_id !== workflowId)
    throw new WorkflowEventsError("contract", 200, "Backend returned a malformed workflow event delta; nothing is displayed.")
  return parsed
}

export async function fetchWorkflowSnapshot(
  workflowId: string, options: { fetchImpl?: EventsFetch } = {},
): Promise<WorkflowSnapshot> {
  const path = workflowSnapshotPath(workflowId)
  if (!path) throw new WorkflowEventsError("validation", 0, "Enter a valid workflow ID.")
  const parsed = parseWorkflowSnapshot(await getJson(path, options.fetchImpl))
  if (!parsed || parsed.workflow_id !== workflowId)
    throw new WorkflowEventsError("contract", 200, "Backend returned a malformed workflow snapshot; nothing is displayed.")
  return parsed
}
