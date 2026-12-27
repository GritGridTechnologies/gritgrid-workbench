/**
 * Live AI Workforce Map + Historical Playback — pure event logic.
 *
 * Types mirror the backend contract in gritgrid-ai PR #65
 * (app/orchestrator/workflow_events.py, feature/workflow-event-contract):
 * append-only events, per-workflow monotonic `seq`, event_id dedupe,
 * snapshot + delta (`events_after`), explicit gaps, OWNER-only scope.
 *
 * That backend slice is contract/in-memory only: there is NO live API
 * route or durable persistence yet. Nothing here fabricates events,
 * states, acceptance, QA or completion; a missing seq is a gap, and an
 * unavailable endpoint is reported as unavailable by the client.
 * No fetching, no secrets, no simulated movement in this module.
 */

export const WORKFLOW_EVENT_TYPES = [
  "created", "decomposed", "assigned", "delivered", "accepted", "started",
  "blocked", "unblocked", "handoff", "reassigned", "qa_review",
  "approval_requested", "approved", "rejected", "completed", "failed",
] as const
export type WorkflowEventType = (typeof WORKFLOW_EVENT_TYPES)[number]

export interface WorkflowEvent {
  event_id: string
  seq: number
  workflow_id: string
  workspace_id: string
  task_id: string | null
  task_number: number | null
  event_type: WorkflowEventType
  actor_id: string
  actor_role: string
  from_agent: string | null
  to_agent: string | null
  occurred_at: string
  recorded_at: string | null
  correlation_id: string
  causation_id: string | null
  /** Bounded, backend-sanitised refs only (approval/review/artifact ids). */
  payload: Record<string, unknown>
}

export interface SeqGap { from_seq: number; to_seq: number }

export interface WorkflowSnapshotTask {
  task_id: string
  task_number: number | null
  state: WorkflowEventType
  holder: string
  last_seq: number
  last_event_id: string
}

export interface WorkflowSnapshot {
  workflow_id: string
  at_seq: number
  tasks: Record<string, WorkflowSnapshotTask>
  gaps: SeqGap[]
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
  const payload = cleanPayload(value.payload)
  if (!event_id || !workflow_id || !workspace_id || !actor_id || !actor_role || !correlation_id) return null
  if (task_id === undefined || from_agent === undefined || to_agent === undefined || causation_id === undefined) return null
  if (!Number.isInteger(value.seq) || (value.seq as number) < 1) return null
  if (value.task_number !== null && value.task_number !== undefined &&
      (!Number.isInteger(value.task_number) || (value.task_number as number) < 1)) return null
  if (!WORKFLOW_EVENT_TYPES.includes(value.event_type as WorkflowEventType)) return null
  if (!isIsoUtc(value.occurred_at)) return null
  if (value.recorded_at !== null && value.recorded_at !== undefined && !isIsoUtc(value.recorded_at)) return null
  if (payload === null) return null
  return {
    event_id, workflow_id, workspace_id, actor_id, actor_role, correlation_id,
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
  const tasks: Record<string, WorkflowSnapshotTask> = {}
  for (const [key, raw] of Object.entries(value.tasks)) {
    if (!isRecord(raw)) return null
    const task_id = reqString(raw.task_id)
    const holder = reqString(raw.holder)
    const last_event_id = reqString(raw.last_event_id)
    if (!task_id || task_id !== key || !holder || !last_event_id) return null
    if (!WORKFLOW_EVENT_TYPES.includes(raw.state as WorkflowEventType)) return null
    if (!Number.isInteger(raw.last_seq) || (raw.last_seq as number) < 1) return null
    if (raw.task_number !== null && raw.task_number !== undefined &&
        (!Number.isInteger(raw.task_number) || (raw.task_number as number) < 1)) return null
    tasks[key] = {
      task_id, holder, last_event_id,
      task_number: (raw.task_number as number | null | undefined) ?? null,
      state: raw.state as WorkflowEventType,
      last_seq: raw.last_seq as number,
    }
  }
  return { workflow_id, at_seq: value.at_seq as number, tasks, gaps, derived: true }
}

/** Gaps in [startSeq+1 .. endSeq] given present seqs. Never interpolated. */
export function computeGaps(seqs: Iterable<number>, startSeq = 0, endSeq?: number): SeqGap[] {
  const have = new Set(seqs)
  const end = endSeq ?? (have.size ? Math.max(...have) : startSeq)
  const gaps: SeqGap[] = []
  let from: number | null = null
  for (let s = startSeq + 1; s <= end; s++) {
    if (!have.has(s)) { if (from === null) from = s }
    else if (from !== null) { gaps.push({ from_seq: from, to_seq: s - 1 }); from = null }
  }
  if (from !== null) gaps.push({ from_seq: from, to_seq: end })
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

/** Task states derived ONLY from events with seq <= cursorSeq. */
export function deriveTasksAt(events: readonly WorkflowEvent[], cursorSeq: number): WorkflowSnapshotTask[] {
  const tasks = new Map<string, WorkflowSnapshotTask>()
  for (const e of events) {
    if (e.seq > cursorSeq || !e.task_id) continue
    tasks.set(e.task_id, {
      task_id: e.task_id,
      task_number: e.task_number ?? tasks.get(e.task_id)?.task_number ?? null,
      state: e.event_type,
      holder: e.to_agent ?? e.actor_id,
      last_seq: e.seq,
      last_event_id: e.event_id,
    })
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
