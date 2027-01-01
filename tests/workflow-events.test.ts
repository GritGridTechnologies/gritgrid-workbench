import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  applyDelta, canViewLiveMap, computeGaps, deriveAnalytics, deriveTasksAt,
  emptyEventLog, filterEvents, loadDeltaPages, initialPlayback, parseWorkflowDelta,
  parseWorkflowEvent, parseWorkflowSnapshot, playbackReducer,
  type WorkflowDelta, type WorkflowEvent,
} from "../lib/workflow-events.ts"
import {
  fetchWorkflowDelta, fetchWorkflowSnapshot, workflowEventsPath,
  workflowSnapshotPath, WorkflowEventsError, type EventsFetch,
} from "../lib/workflow-events-client.ts"
import { isAllowedAiPath } from "../lib/ceo-centre.ts"
import {
  isWorkflowEventsRequest, proxyAuthRoles, selectBackendTokenKind,
} from "../lib/workbench-helpers.ts"

function ev(seq: number, over: Partial<WorkflowEvent> = {}): WorkflowEvent {
  return {
    event_id: `e${seq}`, seq, workflow_id: "wf1", workspace_id: "ws1",
    schema_version: 1, task_id: "t1", task_number: 1, event_type: "assigned",
    prev_status: null, new_status: "assigned", dependency_task_ids: [],
    approval_id: null, reviewer_id: null, findings: [], artifact_ids: [],
    failure_code: null, retry_attempt: null, retry_of_event_id: null,
    actor_id: "techie", actor_role: "orchestrator",
    from_agent: null, to_agent: "sales",
    occurred_at: `2026-12-27T00:00:0${seq}Z`, recorded_at: null,
    correlation_id: "c1", causation_id: null, payload: {}, ...over,
  }
}
function delta(events: WorkflowEvent[], over: Partial<WorkflowDelta> = {}): WorkflowDelta {
  return { workflow_id: "wf1", events, gaps: [], next_after_seq: events.at(-1)?.seq ?? 0, has_more: false, ...over }
}
function fakeFetch(status: number, payload: unknown, calls: string[] = []): EventsFetch {
  return async (input) => { calls.push(input); return { ok: status < 300, status, json: async () => payload } }
}

test("fail-closed parsing: malformed/forbidden/unknown events rejected whole", () => {
  assert.equal(parseWorkflowEvent(ev(1))?.seq, 1)
  for (const bad of [
    null, [], { ...ev(1), seq: 0 }, { ...ev(1), seq: 1.5 },
    { ...ev(1), event_type: "gemini_reviewed" }, // never invent review states
    { ...ev(1), event_id: "" }, { ...ev(1), occurred_at: "yesterday" },
    { ...ev(1), payload: { api_key: "x" } },
    { ...ev(1), payload: { note: "x".repeat(2001) } },
    { ...ev(1), task_number: 0 },
    { ...ev(1), schema_version: 2 },
    { ...ev(1), event_type: "handoff", new_status: "delivered" }, // fabricated ack
    { ...ev(1), event_type: "unblocked", new_status: "working" },
    { ...ev(1), event_type: "decomposed", new_status: "assigned" },
    { ...ev(1), artifact_ids: "a1" },
  ]) assert.equal(parseWorkflowEvent(bad), null, JSON.stringify(bad)?.slice(0, 60))
  assert.equal(parseWorkflowDelta({ workflow_id: "wf1", events: [ev(1), { bad: 1 }], gaps: [], next_after_seq: 1, has_more: false }), null)
  assert.equal(parseWorkflowDelta({ workflow_id: "wf1", events: [ev(1, { workflow_id: "other" })], gaps: [], next_after_seq: 1, has_more: false }), null)
  assert.equal(parseWorkflowSnapshot({ workflow_id: "wf1", at_seq: 1, tasks: {}, gaps: [], derived: false }), null)
  const snap = parseWorkflowSnapshot({ workflow_id: "wf1", at_seq: 1, gaps: [], derived: true,
    tasks: { t1: { task_id: "t1", task_number: 1, state: "assigned", holder: null, assignee: "sales", last_seq: 1, last_event_id: "e1" } } })
  assert.equal(snap?.tasks.t1.state, "assigned") // assigned is not accepted
  assert.equal(snap?.tasks.t1.holder, null)
  assert.equal(snap?.complete, true)
})

test("reducer: dedupe, out-of-order, gaps, contiguous, seq conflict, cross-workflow", () => {
  let s = applyDelta(emptyEventLog, delta([ev(3), ev(1)]))
  assert.deepEqual(s.events.map((e) => e.seq), [1, 3])
  assert.deepEqual(s.gaps, [{ from_seq: 2, to_seq: 2 }])
  assert.equal(s.contiguousThrough, 1)
  s = applyDelta(s, delta([ev(1), ev(2)])) // duplicate e1 idempotent, fills gap
  assert.deepEqual(s.events.map((e) => e.seq), [1, 2, 3])
  assert.deepEqual(s.gaps, [])
  assert.equal(s.contiguousThrough, 3)
  const conflict = applyDelta(s, delta([ev(2, { event_id: "other" })]))
  assert.equal(conflict.events.length, 3); assert.equal(conflict.rejected, 1)
  const cross = applyDelta(s, { ...delta([ev(4)]), workflow_id: "wf2" })
  assert.equal(cross.events.length, 3); assert.equal(cross.rejected, 1)
  assert.deepEqual(computeGaps([1, 4, 5]), [{ from_seq: 2, to_seq: 3 }])
})

test("deriveTasksAt only from events at/before cursor; analytics from events", () => {
  const events = [ev(1), ev(2, { event_type: "accepted", actor_id: "sales", to_agent: null, new_status: "accepted" }),
    ev(3, { event_type: "handoff", from_agent: "sales", to_agent: "qa", task_id: "t2", task_number: 2, new_status: "assigned" })]
  assert.equal(deriveTasksAt(events, 1)[0].state, "assigned")
  assert.equal(deriveTasksAt(events, 1)[0].holder, null) // assignee, not holder
  assert.equal(deriveTasksAt(events, 1)[0].assignee, "sales")
  assert.equal(deriveTasksAt(events, 2)[0].state, "accepted")
  assert.equal(deriveTasksAt(events, 2)[0].holder, "sales")
  const handed = deriveTasksAt([...events,
    ev(4, { event_type: "handoff", actor_id: "sales", from_agent: "sales", to_agent: "qa", new_status: "assigned" }),
    ev(5, { event_type: "unblocked", actor_id: "qa", to_agent: null, new_status: "unblocked" })], 5)[0]
  assert.equal(handed.state, "unblocked") // never delivered/working by inference
  assert.equal(handed.holder, null); assert.equal(handed.assignee, "qa")
  assert.deepEqual(deriveTasksAt(events, 3).map((t) => t.task_number), [1, 2])
  const a = deriveAnalytics(events)
  assert.equal(a.totalEvents, 3); assert.equal(a.handoffs, 1); assert.equal(a.spanMs, 2000)
  assert.equal(deriveAnalytics([]).spanMs, null)
})

test("playback machine: play/pause/step/scrub/speed/filter, ends paused", () => {
  let p = playbackReducer(initialPlayback, { type: "play" }, 3)
  assert.equal(p.playing, true)
  p = playbackReducer(p, { type: "tick" }, 3); assert.equal(p.cursor, 0)
  p = playbackReducer(p, { type: "pause" }, 3)
  p = playbackReducer(p, { type: "tick" }, 3); assert.equal(p.cursor, 0) // paused tick no-op
  p = playbackReducer(p, { type: "step", delta: 1 }, 3); assert.equal(p.cursor, 1)
  p = playbackReducer(p, { type: "scrub", cursor: 99 }, 3); assert.equal(p.cursor, 2)
  p = playbackReducer(p, { type: "step", delta: 1 }, 3); assert.equal(p.cursor, 2)
  p = playbackReducer(p, { type: "speed", speed: 4 }, 3); assert.equal(p.speed, 4)
  p = playbackReducer(p, { type: "play" }, 3); assert.equal(p.cursor, -1) // replay from start
  for (let i = 0; i < 5; i++) p = playbackReducer(p, { type: "tick" }, 3)
  assert.equal(p.cursor, 2); assert.equal(p.playing, false)
  assert.equal(playbackReducer(initialPlayback, { type: "play" }, 0).playing, false)
  const f = { ...initialPlayback, agentFilter: "sales", statusFilter: "accepted" as const }
  assert.equal(filterEvents([ev(1), ev(2, { event_type: "accepted", actor_id: "sales", new_status: "accepted" })], f).length, 1)
})

test("client: exact paths, 404 unavailable (not empty), malformed contract fails", async () => {
  assert.equal(workflowEventsPath("wf1", 5, 100), "/api/ai/orchestrator/workflows/wf1/events?after_seq=5&limit=100")
  assert.equal(workflowSnapshotPath("wf1"), "/api/ai/orchestrator/workflows/wf1/events/snapshot")
  for (const bad of ["", "a/b", "../x", "a b"]) assert.equal(workflowEventsPath(bad), null, bad)
  assert.equal(workflowEventsPath("wf1", -1), null)
  assert.equal(workflowEventsPath("wf1", 0, 501), null)
  const calls: string[] = []
  const d = await fetchWorkflowDelta("wf1", 0, 100, { fetchImpl: fakeFetch(200,
    { workflow_id: "wf1", events: [ev(1)], gaps: [], next_after_seq: 1, has_more: false }, calls) })
  assert.equal(d.events.length, 1); assert.match(calls[0], /after_seq=0/)
  await assert.rejects(fetchWorkflowDelta("wf1", 0, 100, { fetchImpl: fakeFetch(404, { detail: "not found" }) }),
    (e: unknown) => e instanceof WorkflowEventsError && e.kind === "unavailable")
  await assert.rejects(fetchWorkflowDelta("wf1", 0, 100, { fetchImpl: fakeFetch(403, {}) }),
    (e: unknown) => e instanceof WorkflowEventsError && e.kind === "forbidden")
  await assert.rejects(fetchWorkflowSnapshot("wf1", { fetchImpl: fakeFetch(200, { nope: true }) }),
    (e: unknown) => e instanceof WorkflowEventsError && e.kind === "contract")
})

test("auth gating: OWNER-only proxy + UI, exact allowlist, no approver token", () => {
  for (const path of ["orchestrator/workflows/wf1/events", "orchestrator/workflows/wf1/events/snapshot"]) {
    // Backend-absent while orchestrator paused: denied pre-upstream.
    assert.equal(isAllowedAiPath(path), false, path)
    assert.deepEqual(proxyAuthRoles("GET", path), ["OWNER"], path)
    assert.deepEqual(proxyAuthRoles("POST", path), ["OWNER"], path)
    assert.equal(isWorkflowEventsRequest("GET", path), true)
    assert.equal(isWorkflowEventsRequest("POST", path), false)
    assert.equal(selectBackendTokenKind("GET", path), "general")
  }
  for (const bad of ["orchestrator/workflows/wf1/events/extra", "orchestrator/workflows//events",
    "orchestrator/workflows/wf1/events/", "Orchestrator/workflows/wf1/events",
    // Dot segments must never allowlist: upstream URL normalisation would
    // otherwise turn them into a different path than the one checked.
    "orchestrator/workflows/../events", "orchestrator/workflows/./events/snapshot",
    "orchestrator/workflows/-wf1/events", "orchestrator/workflows/wf 1/events"])
    assert.equal(isAllowedAiPath(bad), false, bad)
  // OWNER policy stays broad for the events shape (defence in depth if a
  // near-match ever reached auth), while the allowlist above is exact.
  assert.deepEqual(proxyAuthRoles("GET", "orchestrator/workflows/../events"), ["OWNER"])
  assert.equal(canViewLiveMap("OWNER"), true)
  for (const role of ["MANAGER", "EMPLOYEE", null, undefined]) assert.equal(canViewLiveMap(role), false)
  // Ordinary reads unchanged.
  assert.deepEqual(proxyAuthRoles("GET", "tasks"), ["OWNER", "MANAGER", "EMPLOYEE"])
  const route = readFileSync(new URL("../app/api/ai/[...path]/route.ts", import.meta.url), "utf8")
  // Method+path allowlist: workflow events are GET-only, rejected
  // before auth/upstream like every other non-contract verb.
  assert.match(route, /isAllowedAiMethodPath\(request\.method, path\)/)
  assert.ok(route.indexOf("isAllowedAiMethodPath") < route.indexOf("await requireRole"))
  // OWNER session check precedes the upstream call, and no user-supplied
  // auth headers are forwarded (route passes only method/body/signal
  // upstream; signal is the client-disconnect abort, R89).
  assert.ok(route.indexOf("await requireRole") < route.indexOf("proxyAiRequest("))
  // Header trust boundary (GPT 8275149709): the route may read ONLY
  // Origin / Sec-Fetch-Site / Content-Type, for pre-forward CSRF and
  // JSON checks. No other caller header is read, and the upstream
  // init carries only method/body/signal (server credential is attached by
  // proxyAiRequest itself) — caller Authorization/Cookie/X-* headers
  // are never copied upstream (route-level proof in
  // tests/ai-proxy-route.test.ts hostile-header regression).
  const headerReads = [...route.matchAll(/request\.headers\.get\("([^"]+)"\)/g)]
    .map((m) => m[1]).sort()
  assert.deepEqual(headerReads, ["content-length", "content-type", "origin", "sec-fetch-site"])
  assert.doesNotMatch(route, /request\.headers(?!\.get\("(?:origin|sec-fetch-site|content-type|content-length)"\))/)
  assert.match(route, /\{ method: request\.method, body: body \|\| undefined, signal: request\.signal \}/)
  // Contract references cite #66 repository playback, never stale #65,
  // and state it is not a live API.
  for (const rel of ["../lib/workflow-events-client.ts", "../lib/ceo-centre.ts",
    "../lib/workflow-events.ts", "../docs/live-workforce-map.md",
    "../components/workbench/live-workforce-map.tsx"]) {
    const text = readFileSync(new URL(rel, import.meta.url), "utf8")
    assert.doesNotMatch(text, /#65/, rel)
    assert.match(text, /#66/, rel)
    assert.match(text, /not a live API/i, rel)
  }
  const ui = readFileSync(new URL("../components/workbench/live-workforce-map.tsx", import.meta.url), "utf8")
  assert.match(ui, /canViewLiveMap/)
  assert.doesNotMatch(ui, /Math\.random/)
})

test("paging truncation explicit at 10 pages, resume dedupes, terminates", async () => {
  const page = (after: number) => Promise.resolve(delta([ev(after + 1)],
    { next_after_seq: after + 1, has_more: after + 1 < 12 }))
  const first = await loadDeltaPages(page, emptyEventLog, 0, 10)
  assert.equal(first.truncated, true); assert.equal(first.nextAfterSeq, 10)
  assert.equal(first.state.events.length, 10)
  // Resume overlaps last event (duplicate) then continues to has_more=false.
  const resume = (after: number) => Promise.resolve(delta(
    after === 10 ? [ev(10), ev(11)] : [ev(12)],
    { next_after_seq: after === 10 ? 11 : 12, has_more: after === 10 }))
  const rest = await loadDeltaPages(resume, first.state, first.nextAfterSeq, 10)
  assert.equal(rest.truncated, false); assert.equal(rest.nextAfterSeq, 12)
  assert.deepEqual(rest.state.events.map((e) => e.seq), [1,2,3,4,5,6,7,8,9,10,11,12])
  assert.equal(rest.state.contiguousThrough, 12); assert.deepEqual(rest.state.gaps, [])
  const done = await loadDeltaPages(
    () => Promise.resolve(delta([ev(1)], { next_after_seq: 1, has_more: false })),
    emptyEventLog, 0, 10)
  assert.equal(done.truncated, false)
  const ui = readFileSync(new URL("../components/workbench/live-workforce-map.tsx", import.meta.url), "utf8")
  assert.match(ui, /More history available/); assert.match(ui, /Load more history/)
  assert.match(ui, /truncated: r\.truncated/)
})


test("bounded read: redirect error, oversize/304 fail closed, stream parse", async () => {
  const seen: unknown[] = []
  const streamOf = (text: string) => new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(text)); controller.close() },
  })
  const okPayload = { workflow_id: "wf1", events: [], gaps: [], next_after_seq: 0, has_more: false }
  const fetchStream = (status: number, text: string): EventsFetch =>
    async (_input, init) => {
      seen.push(init)
      return { ok: status < 300, status, json: async () => { throw new Error("json must not be used") }, body: streamOf(text) }
    }
  const delta = await fetchWorkflowDelta("wf1", 0, 100, { fetchImpl: fetchStream(200, JSON.stringify(okPayload)) })
  assert.equal(delta.workflow_id, "wf1")
  assert.equal((seen[0] as { redirect: string }).redirect, "error")
  // Oversize body (>512KiB) fails closed as contract, never partial.
  await assert.rejects(
    fetchWorkflowDelta("wf1", 0, 100, { fetchImpl: fetchStream(200, "x".repeat(600 * 1024)) }),
    (error: unknown) => error instanceof WorkflowEventsError && error.kind === "contract",
  )
  for (const status of [304, 204, 205]) {
    await assert.rejects(
      fetchWorkflowDelta("wf1", 0, 100, { fetchImpl: fetchStream(status, "") }),
      (error: unknown) => error instanceof WorkflowEventsError && error.kind === "contract",
    )
  }
})
