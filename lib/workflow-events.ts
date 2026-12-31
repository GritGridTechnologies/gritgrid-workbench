/**
 * Live AI Workforce Map + Historical Playback — pure event logic.
 *
 * Types mirror the backend contract in gritgrid-ai PR #66
 * (app/orchestrator/workflow_events.py, feature/ai-events-v1, head
 * 80869647): schema_version 1 events on ai_events, per-workflow
 * monotonic `seq`, event_id dedupe, snapshot + delta, explicit gaps,
 * OWNER/workspace scope. The earlier separate-table design is superseded.
 *
 * #66 repository playback is NOT a live API: there is no activated
 * HTTP route or emission yet (migration unapplied,
 * OWNER/workspace claim gated). Nothing here fabricates events,
 * states, acceptance, QA or completion; a missing seq is a gap, and an
 * unavailable endpoint is reported as unavailable by the client.
 * No fetching, no secrets, no simulated movement in this module.
 */

export const WORKFLOW_EVENT_TYPES = [
  "created", "decomposed", "assigned", "delivered", "accepted", "working",
  "started", "blocked", "unblocked", "handoff", "reassigned",
  "waiting_approval", "approval_requested", "approved", "waiting_review",
  "qa_review", "rejected", "retry_scheduled", "completed", "failed",
  "cancelled",
] as const
export type WorkflowEventType = (typeof WORKFLOW_EVENT_TYPES)[number]

export const WORKFLOW_TASK_STATUSES = [
  "created", "assigned", "delivered", "accepted", "working", "blocked",
  "unblocked", "waiting_approval", "waiting_review", "rejected",
  "reassigned", "completed", "failed", "cancelled",
] as const
export type WorkflowTaskStatus = (typeof WORKFLOW_TASK_STATUSES)[number]

/** Status implied by each event (#66 _EVENT_STATUS); null = no move.
 *  Handoff implies assigned (never delivered); unblocked never working. */
export const EVENT_STATUS: Record<WorkflowEventType, WorkflowTaskStatus | null> = {
  created: "created", decomposed: null, assigned: "assigned",
  delivered: "delivered", accepted: "accepted", working: "working",
  started: "working", blocked: "blocked", unblocked: "unblocked",
  handoff: "assigned", reassigned: "reassigned",
  waiting_approval: "waiting_approval", approval_requested: "waiting_approval",
  approved: null, waiting_review: "waiting_review", qa_review: "waiting_review",
  rejected: "rejected", retry_scheduled: "assigned", completed: "completed",
  failed: "failed", cancelled: "cancelled",
}

export interface WorkflowEvent {
  event_id: string
  seq: number
  schema_version: 1
  workflow_id: string
  workspace_id: string
  task_id: string | null
  task_number: number | null
  event_type: WorkflowEventType
  prev_status: WorkflowTaskStatus | null
  new_status: WorkflowTaskStatus | null
  actor_id: string
  actor_role: string
  from_agent: string | null
  to_agent: string | null
  dependency_task_ids: string[]
  approval_id: string | null
  reviewer_id: string | null
  findings: string[]
  artifact_ids: string[]
  failure_code: string | null
  retry_attempt: number | null
  retry_of_event_id: string | null
  occurred_at: string
  recorded_at: string | null
  correlation_id: string
  causation_id: string | null
  /** Bounded, backend-sanitised payload only. */
  payload: Record<string, unknown>
}

export interface SeqGap { from_seq: number; to_seq: number }

export interface WorkflowSnapshotTask {
  task_id: string
  task_number: number | null
  /** Last recorded status; null if no status-moving event yet. */
  state: WorkflowTaskStatus | null
  /** Only after real accepted/working/started; never assignment/handoff. */
  holder: string | null
  assignee: string | null
  last_seq: number
  last_event_id: string
  approval_id: string | null
  reviewer_id: string | null
  findings: string[]
  artifact_ids: string[]
  dependency_task_ids: string[]
  failure_code: string | null
  artifact_ids_truncated: boolean
  retry_attempt: number | null
}

export interface WorkflowSnapshot {
  workflow_id: string
  at_seq: number
  tasks: Record<string, WorkflowSnapshotTask>
  gaps: SeqGap[]
  complete: boolean
  derived: true
}

export interface WorkflowDelta {
  workflow_id: string
  events: WorkflowEvent[]
  gaps: SeqGap[]
  next_after_seq: number
  has_more: boolean
}

const FORBIDDEN_KEY = /(secret|password|token|credential|api[_-]?key|prompt|chain.of.thought|authorization)/i
const MAX_PAYLOAD_KEYS = 32
const MAX_STR = 2000

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}
function reqString(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" && v.length <= MAX_STR ? v : null
}
function optString(v: unknown): string | null | undefined {
  if (v === null || v === undefined) return null
  return typeof v === "string" && v.length <= MAX_STR ? v : undefined
}
function isIsoUtc(v: unknown): v is string {
  return typeof v === "string" && !Number.isNaN(Date.parse(v)) && /(Z|[+-]\d{2}:?\d{2})$/.test(v)
}
function cleanPayload(v: unknown, depth = 0): Record<string, unknown> | null {
  if (v === undefined) return {}
  if (!isRecord(v) || depth > 4 || Object.keys(v).length > MAX_PAYLOAD_KEYS) return null
  for (const [k, val] of Object.entries(v)) {
    if (FORBIDDEN_KEY.test(k)) return null
    if (typeof val === "string" && val.length > MAX_STR) return null
    if (Array.isArray(val) && val.length > 64) return null
    if (isRecord(val) && cleanPayload(val, depth + 1) === null) return null
  }
  return v
}
function optStatus(v: unknown): WorkflowTaskStatus | null | undefined {
  if (v === null || v === undefined) return null
  return WORKFLOW_TASK_STATUSES.includes(v as WorkflowTaskStatus)
    ? (v as WorkflowTaskStatus) : undefined
}
function strList(v: unknown, maxItem = MAX_STR): string[] | null {
  if (v === undefined) return []
  if (!Array.isArray(v) || v.length > 64) return null
  return v.every((x) => typeof x === "string" && x.trim() !== "" && x.length <= maxItem)
    ? (v as string[]) : null
}
function parseGaps(v: unknown): SeqGap[] | null {
  if (!Array.isArray(v)) return null
  const gaps: SeqGap[] = []
  for (const g of v) {
    if (!isRecord(g)) return null
    const { from_seq, to_seq } = g
    if (!Number.isInteger(from_seq) || !Number.isInteger(to_seq)) return null
    if ((from_seq as number) < 1 || (to_seq as number) < (from_seq as number)) return null
    gaps.push({ from_seq: from_seq as number, to_seq: to_seq as number })
  }
  return gaps
}

/** Fail-closed: any malformed field rejects the whole event (null). */
export function parseWorkflowEvent(value: unknown): WorkflowEvent | null {
  if (!isRecord(value)) return null
  const event_id = reqString(value.event_id)
  const workflow_id = reqString(value.workflow_id)
  const workspace_id = reqString(value.workspace_id)
  const actor_id = reqString(value.actor_id)
  const actor_role = reqString(value.actor_role)
  const correlation_id = reqString(value.correlation_id)
  const task_id = optString(value.task_id)
  const from_agent = optString(value.from_agent)
  const to_agent = optString(value.to_agent)
  const causation_id = optString(value.causation_id)
  const approval_id = optString(value.approval_id)
  const reviewer_id = optString(value.reviewer_id)
  const failure_code = optString(value.failure_code)
  const retry_of_event_id = optString(value.retry_of_event_id)
  const prev_status = optStatus(value.prev_status)
  const new_status = optStatus(value.new_status)
  const dependency_task_ids = strList(value.dependency_task_ids, 200)
  const artifact_ids = strList(value.artifact_ids, 200)
  const findings = strList(value.findings)
  const payload = cleanPayload(value.payload)
  if (!event_id || !workflow_id || !workspace_id || !actor_id || !actor_role || !correlation_id) return null
  if (task_id === undefined || from_agent === undefined || to_agent === undefined || causation_id === undefined) return null
  if (approval_id === undefined || reviewer_id === undefined || failure_code === undefined || retry_of_event_id === undefined) return null
  if (prev_status === undefined || new_status === undefined) return null
  if (dependency_task_ids === null || artifact_ids === null || findings === null) return null
  if (value.schema_version !== undefined && value.schema_version !== 1) return null
  if (value.retry_attempt !== null && value.retry_attempt !== undefined &&
      (!Number.isInteger(value.retry_attempt) || (value.retry_attempt as number) < 1)) return null
  if (!Number.isInteger(value.seq) || (value.seq as number) < 1) return null
  if (value.task_number !== null && value.task_number !== undefined &&
      (!Number.isInteger(value.task_number) || (value.task_number as number) < 1)) return null
  if (!WORKFLOW_EVENT_TYPES.includes(value.event_type as WorkflowEventType)) return null
  // Explicit new_status may only restate the implied status (#66):
  // handoff+delivered / unblocked+working fabrications reject whole.
  if (new_status !== null && new_status !== EVENT_STATUS[value.event_type as WorkflowEventType]) return null
  if (!isIsoUtc(value.occurred_at)) return null
  if (value.recorded_at !== null && value.recorded_at !== undefined && !isIsoUtc(value.recorded_at)) return null
  if (payload === null) return null
  return {
    event_id, workflow_id, workspace_id, actor_id, actor_role, correlation_id,
    schema_version: 1, prev_status, new_status, approval_id, reviewer_id,
    failure_code, retry_of_event_id, dependency_task_ids, artifact_ids, findings,
    retry_attempt: (value.retry_attempt as number | null | undefined) ?? null,
    task_id, from_agent, to_agent, causation_id, payload,
    seq: value.seq as number,
    task_number: (value.task_number as number | null | undefined) ?? null,
    event_type: value.event_type as WorkflowEventType,
    occurred_at: value.occurred_at,
    recorded_at: (value.recorded_at as string | null | undefined) ?? null,
  }
}

export function parseWorkflowDelta(value: unknown): WorkflowDelta | null {
  if (!isRecord(value)) return null
  const workflow_id = reqString(value.workflow_id)
  const gaps = parseGaps(value.gaps)
  if (!workflow_id || gaps === null || !Array.isArray(value.events)) return null
  if (!Number.isInteger(value.next_after_seq) || (value.next_after_seq as number) < 0) return null
  if (typeof value.has_more !== "boolean") return null
  const events: WorkflowEvent[] = []
  for (const raw of value.events) {
    const e = parseWorkflowEvent(raw)
    if (!e || e.workflow_id !== workflow_id) return null // fail closed, no partial delta
    events.push(e)
  }
  return { workflow_id, events, gaps, next_after_seq: value.next_after_seq as number, has_more: value.has_more }
}

export function parseWorkflowSnapshot(value: unknown): WorkflowSnapshot | null {
  if (!isRecord(value) || value.derived !== true) return null
  const workflow_id = reqString(value.workflow_id)
  const gaps = parseGaps(value.gaps)
  if (!workflow_id || gaps === null || !isRecord(value.tasks)) return null
  if (!Number.isInteger(value.at_seq) || (value.at_seq as number) < 0) return null
  if (value.complete !== undefined && typeof value.complete !== "boolean") return null
  const tasks: Record<string, WorkflowSnapshotTask> = {}
  for (const [key, raw] of Object.entries(value.tasks)) {
    if (!isRecord(raw)) return null
    const task_id = reqString(raw.task_id)
    const holder = optString(raw.holder)
    const assignee = optString(raw.assignee)
    const last_event_id = reqString(raw.last_event_id)
    const state = optStatus(raw.state)
    const approval_id = optString(raw.approval_id)
    const reviewer_id = optString(raw.reviewer_id)
    const failure_code = optString(raw.failure_code)
    const findings = strList(raw.findings)
    const artifact_ids = strList(raw.artifact_ids, 200)
    const dependency_task_ids = strList(raw.dependency_task_ids, 200)
    if (!task_id || task_id !== key || holder === undefined || assignee === undefined || !last_event_id) return null
    if (state === undefined || approval_id === undefined || reviewer_id === undefined || failure_code === undefined) return null
    if (findings === null || artifact_ids === null || dependency_task_ids === null) return null
    if (!Number.isInteger(raw.last_seq) || (raw.last_seq as number) < 1) return null
    if (raw.task_number !== null && raw.task_number !== undefined &&
        (!Number.isInteger(raw.task_number) || (raw.task_number as number) < 1)) return null
    if (raw.retry_attempt !== null && raw.retry_attempt !== undefined &&
        (!Number.isInteger(raw.retry_attempt) || (raw.retry_attempt as number) < 1)) return null
    if (raw.artifact_ids_truncated !== undefined && typeof raw.artifact_ids_truncated !== "boolean") return null
    tasks[key] = {
      task_id, holder, assignee, last_event_id, state, approval_id, reviewer_id,
      failure_code, findings, artifact_ids, dependency_task_ids,
      artifact_ids_truncated: raw.artifact_ids_truncated === true,
      retry_attempt: (raw.retry_attempt as number | null | undefined) ?? null,
      task_number: (raw.task_number as number | null | undefined) ?? null,
      last_seq: raw.last_seq as number,
    }
  }
  return { workflow_id, at_seq: value.at_seq as number, tasks, gaps,
    complete: value.complete === undefined ? gaps.length === 0 : (value.complete as boolean),
    derived: true }
}

/** Gaps in [startSeq+1 .. endSeq] given present seqs. Never interpolated. */
export function computeGaps(seqs: Iterable<number>, startSeq = 0, endSeq?: number): SeqGap[] {
  const sorted = [...new Set(seqs)].filter((q) => q > startSeq).sort((a, b) => a - b)
  const end = endSeq ?? (sorted.length ? sorted[sorted.length - 1] : startSeq)
  const gaps: SeqGap[] = []
  let prev = startSeq
  for (const seq of sorted) {
    if (seq > end) break
    if (seq > prev + 1) gaps.push({ from_seq: prev + 1, to_seq: seq - 1 })
    prev = Math.max(prev, seq)
  }
  if (prev < end) gaps.push({ from_seq: prev + 1, to_seq: end })
  return gaps
}

export interface EventLogState {
  workflow_id: string | null
  /** Ordered by seq, deduped by event_id (first wins). */
  events: WorkflowEvent[]
  gaps: SeqGap[]
  /** Highest contiguous seq from 1; playback must not claim beyond a gap. */
  contiguousThrough: number
  rejected: number
}

export const emptyEventLog: EventLogState = {
  workflow_id: null, events: [], gaps: [], contiguousThrough: 0, rejected: 0,
}

/**
 * Reducer: merge a delta (any order, duplicates allowed) into the log.
 * Cross-workflow events and seq conflicts (same seq, different event_id)
 * are rejected and counted, never silently merged.
 */
export function applyDelta(state: EventLogState, delta: WorkflowDelta): EventLogState {
  if (state.workflow_id !== null && state.workflow_id !== delta.workflow_id) {
    return { ...state, rejected: state.rejected + delta.events.length }
  }
  const byId = new Map(state.events.map((e) => [e.event_id, e]))
  const bySeq = new Map(state.events.map((e) => [e.seq, e]))
  let rejected = state.rejected
  for (const e of delta.events) {
    if (byId.has(e.event_id)) continue // dedupe, idempotent retry
    const clash = bySeq.get(e.seq)
    if (clash && clash.event_id !== e.event_id) { rejected++; continue }
    byId.set(e.event_id, e); bySeq.set(e.seq, e)
  }
  const events = [...byId.values()].sort((a, b) => a.seq - b.seq)
  const gaps = computeGaps(events.map((e) => e.seq))
  let contiguousThrough = 0
  for (const e of events) {
    if (e.seq === contiguousThrough + 1) contiguousThrough = e.seq
    else break
  }
  return { workflow_id: delta.workflow_id, events, gaps, contiguousThrough, rejected }
}

export interface DeltaPageLoad { state: EventLogState; nextAfterSeq: number; truncated: boolean }
/** Bounded paging: truncated=true iff cap reached while has_more; resume from nextAfterSeq. */
export async function loadDeltaPages(
  fetchPage: (afterSeq: number) => Promise<WorkflowDelta>,
  initial: EventLogState, afterSeq: number, maxPages = 10,
): Promise<DeltaPageLoad> {
  let state = initial, after = afterSeq
  for (let page = 0; page < maxPages; page++) {
    const delta = await fetchPage(after)
    state = applyDelta(state, delta); after = delta.next_after_seq
    if (!delta.has_more) return { state, nextAfterSeq: after, truncated: false }
  }
  return { state, nextAfterSeq: after, truncated: true }
}

/** Task states derived ONLY from events with seq <= cursorSeq (#66 builder). */
export function deriveTasksAt(events: readonly WorkflowEvent[], cursorSeq: number): WorkflowSnapshotTask[] {
  const tasks = new Map<string, WorkflowSnapshotTask>()
  for (const e of events) {
    if (e.seq > cursorSeq || !e.task_id) continue
    let t = tasks.get(e.task_id)
    if (!t) {
      t = { task_id: e.task_id, task_number: e.task_number, state: null,
        holder: null, assignee: null, last_seq: e.seq, last_event_id: e.event_id,
        approval_id: null, reviewer_id: null, findings: [], artifact_ids: [],
        dependency_task_ids: [], failure_code: null,
        artifact_ids_truncated: false, retry_attempt: null }
      tasks.set(e.task_id, t)
    }
    if (e.task_number !== null) t.task_number = e.task_number
    const status = e.new_status ?? EVENT_STATUS[e.event_type]
    if (status !== null) t.state = status
    if (e.to_agent) t.assignee = e.to_agent
    if (e.event_type === "accepted" || e.event_type === "working" || e.event_type === "started") {
      t.holder = e.actor_id; t.assignee = e.actor_id
    } else if (e.event_type === "assigned" || e.event_type === "reassigned" || e.event_type === "handoff") {
      t.holder = null
    }
    if (e.approval_id) t.approval_id = e.approval_id
    if (e.reviewer_id) t.reviewer_id = e.reviewer_id
    if (e.findings.length) t.findings = [...e.findings]
    for (const id of e.artifact_ids) {
      if (t.artifact_ids.includes(id)) continue
      if (t.artifact_ids.length >= 100) { t.artifact_ids_truncated = true; continue }
      t.artifact_ids.push(id)
    }
    if (e.dependency_task_ids.length) t.dependency_task_ids = [...e.dependency_task_ids]
    t.failure_code = e.failure_code
    if (e.retry_attempt !== null) t.retry_attempt = e.retry_attempt
    t.last_seq = e.seq; t.last_event_id = e.event_id
  }
  return [...tasks.values()].sort(
    (a, b) => (a.task_number ?? Number.MAX_SAFE_INTEGER) - (b.task_number ?? Number.MAX_SAFE_INTEGER) || a.task_id.localeCompare(b.task_id),
  )
}

export type PlaybackSpeed = 1 | 2 | 4
export interface PlaybackState {
  /** Index into ordered events; -1 = before first event. */
  cursor: number
  playing: boolean
  speed: PlaybackSpeed
  agentFilter: string | null
  statusFilter: WorkflowEventType | null
}
export const initialPlayback: PlaybackState = {
  cursor: -1, playing: false, speed: 1, agentFilter: null, statusFilter: null,
}
export type PlaybackAction =
  | { type: "play" } | { type: "pause" } | { type: "toggle" }
  | { type: "step"; delta: 1 | -1 }
  | { type: "scrub"; cursor: number }
  | { type: "tick" }
  | { type: "speed"; speed: PlaybackSpeed }
  | { type: "filter-agent"; agent: string | null }
  | { type: "filter-status"; status: WorkflowEventType | null }
  | { type: "reset" }

/** Pure playback machine over real events only; tick advances one event. */
export function playbackReducer(state: PlaybackState, action: PlaybackAction, eventCount: number): PlaybackState {
  const max = eventCount - 1
  const clamp = (c: number) => Math.max(-1, Math.min(max, Math.trunc(c)))
  switch (action.type) {
    case "play": return eventCount === 0 ? { ...state, playing: false } : { ...state, playing: true, cursor: state.cursor >= max ? -1 : state.cursor }
    case "pause": return { ...state, playing: false }
    case "toggle": return playbackReducer(state, { type: state.playing ? "pause" : "play" }, eventCount)
    case "step": return { ...state, playing: false, cursor: clamp(state.cursor + action.delta) }
    case "scrub": return { ...state, playing: false, cursor: clamp(action.cursor) }
    case "tick":
      if (!state.playing) return state
      return state.cursor >= max ? { ...state, playing: false } : { ...state, cursor: state.cursor + 1, playing: state.cursor + 1 < max }
    case "speed": return { ...state, speed: action.speed }
    case "filter-agent": return { ...state, agentFilter: action.agent }
    case "filter-status": return { ...state, statusFilter: action.status }
    case "reset": return { ...initialPlayback, speed: state.speed }
  }
}

export function filterEvents(events: readonly WorkflowEvent[], p: PlaybackState): WorkflowEvent[] {
  return events.filter((e) =>
    (p.agentFilter === null || e.actor_id === p.agentFilter || e.to_agent === p.agentFilter || e.from_agent === p.agentFilter) &&
    (p.statusFilter === null || e.event_type === p.statusFilter))
}

export interface WorkflowAnalytics {
  totalEvents: number
  byType: Partial<Record<WorkflowEventType, number>>
  byAgent: Record<string, number>
  handoffs: number
  blockedEvents: number
  /** Derived from first/last occurred_at only; null when <2 events. */
  spanMs: number | null
}
export function deriveAnalytics(events: readonly WorkflowEvent[]): WorkflowAnalytics {
  const byType: WorkflowAnalytics["byType"] = {}
  const byAgent: Record<string, number> = {}
  for (const e of events) {
    byType[e.event_type] = (byType[e.event_type] ?? 0) + 1
    byAgent[e.actor_id] = (byAgent[e.actor_id] ?? 0) + 1
  }
  return {
    totalEvents: events.length, byType, byAgent,
    handoffs: byType.handoff ?? 0,
    blockedEvents: byType.blocked ?? 0,
    spanMs: events.length >= 2
      ? Date.parse(events[events.length - 1].occurred_at) - Date.parse(events[0].occurred_at)
      : null,
  }
}

/** Owner-only surface (backend contract is OWNER/workspace scoped). */
export function canViewLiveMap(role: string | null | undefined): boolean {
  return role === "OWNER"
}

/** Events recorded at/before playback cursor seq; future never leaks. */
export function eventsAtCursor(events: readonly WorkflowEvent[], cursorSeq: number): WorkflowEvent[] {
  if (!Number.isInteger(cursorSeq) || cursorSeq < 0) return []
  return events.filter((e) => e.seq <= cursorSeq)
}
export function deriveAnalyticsAt(events: readonly WorkflowEvent[], cursorSeq: number): WorkflowAnalytics {
  return deriveAnalytics(eventsAtCursor(events, cursorSeq))
}
