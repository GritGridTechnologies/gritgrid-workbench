# Live AI Workforce Map + Historical Playback (Workbench slice)

Owner-confirmed 2026-12-27; Buchiki design note on Workbench PR #14
(comment 8110780228): backend event contract first, no frontend playback
until a persisted event source exists.

## Contract dependency (not yet live)

Backend contract: gritgrid-ai PR #66 `feature/ai-events-v1` head
`80869647` (`app/orchestrator/workflow_events.py`) — schema_version 1
events extending `ai_events` (#65 separate table superseded), per-workflow
monotonic `seq`, `event_id` dedupe, snapshot + delta, explicit gaps,
OWNER + workspace scope, bounded payload. Snapshot tasks split
`assignee` from `holder` (holder only after accepted/working/started;
handoff = assigned, never delivered; unblocked never working; explicit
`new_status` may only restate the implied status). **No API route or
emission yet; migration unapplied** (claim/route/emission gated).

This Workbench slice therefore renders only from fetched events and shows
an explicit *unavailable* state until the backend route exists. It never
simulates dots, movement, acceptance, QA, reviews or completion.

## Proposed exact proxy paths (OWNER-only, GET-only; NOT agreed backend endpoint)

- `GET /api/ai/orchestrator/workflows/{workflow_id}/events?after_seq=N&limit=M`
- `GET /api/ai/orchestrator/workflows/{workflow_id}/events/snapshot`

Allowlisted as exact patterns in `lib/ceo-centre.ts`; role policy in
`lib/workbench-helpers.ts` (`proxyAuthRoles`) returns `["OWNER"]` for
these paths, and the proxy route rejects non-GET with 405 before auth.
The approver credential is never selected for these reads.

## UI

Prominent Owner section on Dashboard/CEO: Live Workflow, Historical
Playback (play/pause/step/scrub, speed 1x/2x/4x, agent/status filters),
Agent Workforce, Task Inspector, Event Timeline, Analytics — all derived
from the fetched event log (`lib/workflow-events.ts`). Numbered task dots
transition only when a real event changes a task's state/holder.
Empty, gap, malformed (fail-closed) and unavailable states are distinct.

## Preview plan

No Preview signup/backend smoke until Preview isolation, named principal,
seed and real email are owner-verified. After the backend route lands:
owner signs in on isolated Preview, loads a known workflow id, verifies
snapshot+delta, gap signalling and playback against persisted events.
