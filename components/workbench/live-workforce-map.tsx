"use client"

import * as React from "react"
import { Pause, Play, ShieldCheck, SkipBack, SkipForward } from "lucide-react"
import {
  canViewLiveMap, loadDeltaPages, deriveAnalyticsAt, deriveTasksAt, emptyEventLog, eventsAtCursor,
  filterEvents, initialPlayback, playbackReducer, WORKFLOW_EVENT_TYPES,
  type EventLogState, type PlaybackState, type WorkflowEventType, type WorkflowTaskStatus,
} from "@/lib/workflow-events"
import { fetchWorkflowDelta, WorkflowEventsError } from "@/lib/workflow-events-client"

/**
 * Owner-only Live Workflow / Historical Playback section.
 * Renders ONLY from fetched persisted events (gritgrid-ai PR #66
 * repository contract; #66 playback is not a live API and supplies no
 * activated HTTP route). The proposed proxy paths are proposals only,
 * so the truthful default after a load
 * attempt is "unavailable" — never simulated dots/movement/reviews.
 * Numbered task dots transition only when a real event at the playback
 * cursor changes that task's state or holder.
 */
type LoadState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "unavailable" | "error"; message: string }
  | { kind: "ready"; truncated: boolean; nextAfterSeq: number }

const STAGE: Record<WorkflowTaskStatus, number> = {
  created: 0, assigned: 2, delivered: 3, accepted: 4, working: 5,
  blocked: 5, unblocked: 5, reassigned: 6, waiting_review: 7,
  waiting_approval: 7, rejected: 8, completed: 9, failed: 9, cancelled: 9,
}

export function LiveWorkforceMap({ role, signedIn }: { role: string | null | undefined; signedIn: boolean }) {
  const isOwner = canViewLiveMap(role)
  const [workflowId, setWorkflowId] = React.useState("")
  const [load, setLoad] = React.useState<LoadState>({ kind: "idle" })
  const [log, setLog] = React.useState<EventLogState>(emptyEventLog)
  const [playback, setPlayback] = React.useState<PlaybackState>(initialPlayback)
  const [selectedTask, setSelectedTask] = React.useState<string | null>(null)

  const dispatch = React.useCallback(
    (action: Parameters<typeof playbackReducer>[1]) =>
      setPlayback((p) => playbackReducer(p, action, log.events.length)),
    [log.events.length],
  )

  React.useEffect(() => {
    if (!playback.playing) return
    const id = setInterval(() => dispatch({ type: "tick" }), 1000 / playback.speed)
    return () => clearInterval(id)
  }, [playback.playing, playback.speed, dispatch])

  async function loadPages(initial: EventLogState, after: number) {
    // Bounded paging: at most 10 pages x 500 events per load; truncation explicit.
    const r = await loadDeltaPages((a) => fetchWorkflowDelta(workflowId.trim(), a, 500), initial, after, 10)
    setLog(r.state)
    setPlayback({ ...initialPlayback, cursor: r.state.events.length - 1 })
    setSelectedTask(null)
    setLoad({ kind: "ready", truncated: r.truncated, nextAfterSeq: r.nextAfterSeq })
  }
  async function onLoadMore() {
    if (!isOwner || load.kind !== "ready" || !load.truncated) return
    const after = load.nextAfterSeq
    setLoad({ kind: "loading" })
    try { await loadPages(log, after) } catch (err) {
      setLoad({ kind: "error", message: err instanceof Error ? err.message : "More history could not be loaded." })
    }
  }
  async function onLoad(event: React.FormEvent) {
    event.preventDefault()
    if (!isOwner || load.kind === "loading") return
    setLoad({ kind: "loading" })
    try {
      await loadPages(emptyEventLog, 0)
    } catch (err) {
      setLog(emptyEventLog)
      setPlayback(initialPlayback)
      setLoad(err instanceof WorkflowEventsError && err.kind === "unavailable"
        ? { kind: "unavailable", message: err.message }
        : { kind: "error", message: err instanceof Error ? err.message : "Workflow events could not be loaded." })
    }
  }

  const cursorSeq = playback.cursor >= 0 ? (log.events[playback.cursor]?.seq ?? 0) : 0
  const tasks = deriveTasksAt(log.events, cursorSeq)
  const visibleEvents = filterEvents(log.events, playback)
  const analytics = deriveAnalyticsAt(log.events, cursorSeq)
  const agents = [...new Set(log.events.flatMap((e) => [e.actor_id, e.to_agent].filter(Boolean) as string[]))]
  const inspected = tasks.find((t) => t.task_id === selectedTask) ?? null
  const inspectedEvents = inspected ? eventsAtCursor(log.events, cursorSeq).filter((e) => e.task_id === inspected.task_id) : []

  return (
    <section className="surfacePanel" aria-label="Live AI workforce map">
      <span className="workbenchEyebrow">OWNER · LIVE AI WORKFORCE MAP</span>
      <h3>Live Workflow &amp; Historical Playback</h3>
      <p>
        Agent Workforce, Task Inspector, Event Timeline and Analytics below are
        derived only from persisted workflow events. Nothing is simulated:
        if the backend event source is unavailable or has gaps, that is shown
        explicitly instead of invented movement.
      </p>
      {!isOwner ? (
        <p role="status"><ShieldCheck className="size-4" />{" "}
          {signedIn
            ? "Live workflow events are restricted to the owner."
            : "Sign in as the owner to view live workflow events."}
        </p>
      ) : (
        <>
          <form onSubmit={onLoad}>
            <input
              aria-label="Workflow ID" value={workflowId} maxLength={128}
              onChange={(e) => setWorkflowId(e.target.value)}
              placeholder="Workflow ID (persisted backend workflow)"
            />
            <button type="submit" className="primaryButton" disabled={load.kind === "loading" || !workflowId.trim()}>
              {load.kind === "loading" ? "Loading events…" : "Load workflow events"}
            </button>
          </form>
          {load.kind === "idle" && <p role="status">No workflow loaded yet. Enter a workflow ID to fetch its persisted events.</p>}
          {(load.kind === "unavailable" || load.kind === "error") && (
            <p role="alert">{load.message}</p>
          )}
          {load.kind === "ready" && log.events.length === 0 && (
            <p role="status">This workflow has no persisted events yet. No map is drawn from empty data.</p>
          )}
          {load.kind === "ready" && load.truncated && (
            <p role="alert">More history available — this view is incomplete (truncated at the page cap).
              <button type="button" className="primaryButton" onClick={onLoadMore}>Load more history</button></p>
          )}
          {load.kind === "ready" && log.events.length > 0 && (
            <>
              {log.gaps.length > 0 && (
                <p role="alert">
                  Event gap: missing seq {log.gaps.map((g) => g.from_seq === g.to_seq ? `${g.from_seq}` : `${g.from_seq}–${g.to_seq}`).join(", ")}.
                  Playback shows only recorded events; missing transitions are not fabricated.
                  Contiguous through seq {log.contiguousThrough}.
                </p>
              )}
              <div aria-label="Historical playback controls">
                <button type="button" aria-label="Step back" onClick={() => dispatch({ type: "step", delta: -1 })}><SkipBack className="size-4" /></button>
                <button type="button" aria-label={playback.playing ? "Pause" : "Play"} onClick={() => dispatch({ type: "toggle" })}>
                  {playback.playing ? <Pause className="size-4" /> : <Play className="size-4" />}
                </button>
                <button type="button" aria-label="Step forward" onClick={() => dispatch({ type: "step", delta: 1 })}><SkipForward className="size-4" /></button>
                <input
                  type="range" aria-label="Scrub playback" min={-1} max={log.events.length - 1}
                  value={playback.cursor}
                  onChange={(e) => dispatch({ type: "scrub", cursor: Number(e.target.value) })}
                />
                <span>Event {playback.cursor + 1} / {log.events.length}{cursorSeq ? ` · seq ${cursorSeq}` : ""}</span>
                {([1, 2, 4] as const).map((s) => (
                  <button key={s} type="button" aria-pressed={playback.speed === s}
                    onClick={() => dispatch({ type: "speed", speed: s })}>{s}x</button>
                ))}
                <select aria-label="Filter by agent" value={playback.agentFilter ?? ""}
                  onChange={(e) => dispatch({ type: "filter-agent", agent: e.target.value || null })}>
                  <option value="">All agents</option>
                  {agents.map((a) => <option key={a} value={a}>{a}</option>)}
                </select>
                <select aria-label="Filter by status" value={playback.statusFilter ?? ""}
                  onChange={(e) => dispatch({ type: "filter-status", status: (e.target.value || null) as WorkflowEventType | null })}>
                  <option value="">All statuses</option>
                  {WORKFLOW_EVENT_TYPES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>

              <h4>Agent Workforce</h4>
              {tasks.length === 0
                ? <p role="status">No task events at this point in playback.</p>
                : (
                  <div aria-label="Numbered task map">
                    {tasks.map((t) => (
                      <button key={t.task_id} type="button" onClick={() => setSelectedTask(t.task_id)}
                        aria-label={`Task ${t.task_number ?? t.task_id}, ${t.state ?? "no recorded status"}, ${t.holder ? `held by ${t.holder}` : `assigned to ${t.assignee ?? "nobody yet"}, not yet accepted`}`}
                        style={{
                          transform: `translateX(${(t.state ? STAGE[t.state] : 0) * 28}px)`,
                          transition: "transform 600ms ease",
                        }}>
                        {t.task_number ?? "·"} {t.holder ?? t.assignee ?? "—"} · {t.state ?? "recorded"}
                      </button>
                    ))}
                  </div>
                )}

              <h4>Task Inspector</h4>
              {inspected ? (
                <div>
                  <p>Task {inspected.task_number ?? inspected.task_id} ({inspected.task_id}) — {inspected.state},
                    {inspected.holder ? `held by ${inspected.holder}` : `assigned to ${inspected.assignee ?? "nobody yet"} (not yet accepted)`},
                    last seq {inspected.last_seq}.</p>
                  <ul>{inspectedEvents.map((e) => (
                    <li key={e.event_id}>#{e.seq} {e.event_type} · {e.actor_id}
                      {e.from_agent || e.to_agent ? ` · ${e.from_agent ?? "—"} → ${e.to_agent ?? "—"}` : ""}
                      {" "}· {e.occurred_at}
                      {e.approval_id ? ` · approval ${e.approval_id}` : ""}
                      {e.reviewer_id ? ` · reviewer ${e.reviewer_id}` : ""}
                      {e.artifact_ids.length ? ` · artifacts ${e.artifact_ids.join(", ")}` : ""}
                    </li>))}
                  </ul>
                </div>
              ) : <p role="status">Select a numbered task dot to inspect its recorded events.</p>}

              <h4>Event Timeline</h4>
              {visibleEvents.length === 0
                ? <p role="status">No events match the current filters.</p>
                : <ol>{visibleEvents.map((e) => (
                    <li key={e.event_id} aria-current={e.seq === cursorSeq || undefined}>
                      #{e.seq} {e.event_type} · task {e.task_number ?? e.task_id ?? "—"} · {e.actor_id} · {e.occurred_at}
                    </li>))}
                  </ol>}

              <h4>Analytics at playback cursor</h4>
              <p>{analytics.totalEvents} events · {analytics.handoffs} handoffs · {analytics.blockedEvents} blocked
                {analytics.spanMs !== null ? ` · span ${Math.round(analytics.spanMs / 1000)}s (first→last recorded event)` : ""}</p>
              <ul>{Object.entries(analytics.byType).map(([k, v]) => <li key={k}>{k}: {v}</li>)}</ul>
            </>
          )}
        </>
      )}
    </section>
  )
}
