# Dashboard ↔ backend contract (Workbench → Render)

Status: contract of record for the draft Workbench stack (stacked
successor on gritgrid-workbench #51). This document describes what the Workbench
proxy will forward today; it is not proof of live authenticated
integration. Authenticated/backend-linked E2E remains NOT VERIFIED
until an owner-controlled session completes the smoke checklist at
the end of this document against a disposable/test backend first,
then production with explicit owner approval. No merge, deploy,
Preview promotion, production env/secret, DNS or provider change is
authorised by this document.

## Transport and trust boundary

- The browser never calls the Render backend directly. It calls the
  same-origin Workbench proxy `GET|POST|PUT|DELETE /api/ai/<path>`;
  the proxy attaches a server-only bearer credential and forwards to
  `GRITGRID_AI_API_URL` (names only; values never in repo/chat).
- Only the exact method+path shapes in the table below are forwarded
  (`isAllowedAiMethodPath` in `lib/ceo-centre.ts`). Any other path is
  a pre-forward 404 and any other verb on a known path is a
  pre-forward 405; no backend credential is attached to either.
- Query strings are allowlisted per route and never forwarded
  verbatim (`validateProxyQuery` in `lib/ceo-centre.ts`): only
  `GET tasks?status`, `GET memory?query`, `GET approvals?status`
  (pending/approved/rejected only) and `GET events|runs?limit`
  (1-100) may carry a parameter, each value-validated and the
  forwarded search canonically rebuilt. Every other shape accepts
  no query parameters. Unknown, duplicate, malformed, encoded-key,
  oversized (raw search over 1024 chars) or control/bidi-bearing
  input is a pre-forward 400 (`query-not-allowed`) with no echo of
  the rejected query, checked after backend-absent/allowlist/
  method/CSRF and before auth or upstream. Approval-decision
  routes keep their exact no-query rule.
- Mutations additionally require same-origin (Origin/Sec-Fetch-Site)
  and a JSON content type, a bounded body, and a Workbench session
  with the role in the table (`proxyAuthRoles`).
- Credential selection (`selectBackendTokenKind`): `GET health`
  carries no credential; exact approval decisions carry the
  approver credential (`GRITGRID_AI_APPROVER_TOKEN`, intended
  backend principal `workbench-approver`); every other forwarded
  request carries the general credential (`GRITGRID_AI_API_TOKEN`).
  Scope of the fail-closed claim (Workbench code only): a missing
  approver credential fails closed pre-forward, equal general and
  approver values fail closed pre-forward on any credentialed
  request, and a missing general credential fails closed
  pre-forward in production (tokenless local development is
  allowed, and public `GET health` is exempt). That the backend
  enforces the intended `workbench-approver` principal — rather
  than accepting any named principal — is backend-side and NOT
  proven by this document or the Workbench code; it must be
  verified against a disposable backend before any live claim.
- Failure honesty: a post-forward ambiguous mutation failure
  (5xx/408/429, timeout, network, invalid/empty/scalar JSON 2xx,
  304) is outcome-unknown — check persisted state, do not resubmit
  blindly. Definitive 204/205 succeed with no body. Read 429 passes
  through with a numeric Retry-After clamped to 1–300s. A definite
  upstream 4xx (incl. read 408/429 and mutation 425) keeps its
  status but its body is never forwarded verbatim: the proxy
  substitutes a canonical Workbench detail, so upstream detail
  cannot echo request data or internal diagnostics to the browser
  (upstream 401 and approval-decision 403 keep their existing
  backend-auth diagnostics; Workbench-generated pre-forward
  diagnostics are unchanged). Read 5xx bodies are canonicalised
  the same way (status preserved, incl. public health 5xx), with
  one exception: an exact-match canonical backend-config 503
  detail (`API principal token configuration is invalid` or
  `API authentication is not configured`) survives as the sole
  `detail` field so config classification keeps working; extra
  upstream fields are dropped. The browser client's `AiApiError`
  carries `outcomeUnknown` (required constructor argument), true
  only for ambiguous mutations; UI classifiers consume it as the
  authoritative retry-safety signal and never echo raw upstream
  detail.

## Forwarded shapes and roles

Roles: `public` = no session; `read` = OWNER/MANAGER/EMPLOYEE;
`mutate` = OWNER/MANAGER; `owner` = OWNER only.

| Method | Backend path | Role | Credential |
|---|---|---|---|
| GET | `health` | public | none |
| GET | `agents` | read | general |
| GET | `agents/{name}` | read | general |
| POST | `api/agents/ceo/tasks` | mutate | general |
| GET | `workforce/status` | read | general |
| GET | `tasks` | read | general |
| POST | `tasks` | mutate | general |
| GET | `tasks/{id}` | read | general |
| POST | `tasks/{id}/execute` | mutate | general |
| POST | `tasks/{id}/cancel` | mutate | general |
| POST | `orchestrator/run` | mutate | general |
| POST | `orchestrator/workflows/{id}/resume` | mutate | general |
| GET | `artifacts` | read | general |
| GET | `artifacts/{id}` | read | general |
| GET | `providers` | read | general |
| GET | `memory` | read | general |
| POST | `memory` | mutate | general |
| PUT | `memory/{id}` | mutate | general |
| DELETE | `memory/{id}` | mutate | general |
| GET | `approvals` | read | general |
| POST | `approvals/{id}/approve` | owner | approver |
| POST | `approvals/{id}/reject` | owner | approver |
| GET | `events` | read | general |
| GET | `runs` | read | general |

Backend-path column: paths are the upstream paths on the backend
origin, without the leading slash. Every forwarded shape maps
1:1 from its proxy path (`/api/ai/<path>` to `/<path>`) except the
sole rewrite exception: proxy path `agents/ceo/tasks` is rewritten
to backend path `/api/agents/ceo/tasks`. Placeholder types:
`approvals/{id}` and `memory/{id}` ids are numeric only;
`agents/{name}`, `tasks/{id}`, `artifacts/{id}` and
`orchestrator/workflows/{id}` are single opaque path segments.

Response-shape guards the dashboard applies before showing data as
live: health is judged from the response body, never the HTTP
status alone — the backend `/health` can return HTTP 200 with a
degraded body, so a 200 is not proof of health. The guard
(`backendHealthIsOk`) requires `status` and `database` to report
`healthy` (trimmed, case-insensitive); `api` may be absent, but
if present it must also report `healthy`.
`workforce/status` must carry a positive status and exact
non-negative integer counts; approval lists are deduped by id with
terminal records winning and partial-list failure labelled, never
silently rendered as complete.

## Explicitly not forwarded (backend-absent)

While the orchestrator is paused these shapes are denied
pre-upstream with a clear unavailable response and their panels
stay unmounted; they return only when the deployed backend exposes
the routes and a fresh review accepts the wiring:

- `POST orchestrator/techie/run`
- `GET orchestrator/catalog`
- `GET orchestrator/workflows/{id}/events`
- `GET orchestrator/workflows/{id}/events/snapshot`

## Authenticated smoke checklist (disposable backend first)

1. Signed-out visit to a protected page redirects to login-first.
2. Owner sign-in succeeds; dashboard loads agents, workforce
   status, tasks, approvals, artifacts from the backend (not
   guest/mock data), with honest degraded/error states when the
   backend is stopped.
3. EMPLOYEE can read but cannot mutate or decide approvals;
   MANAGER can mutate but cannot decide approvals; OWNER decision
   succeeds only with the distinct approver credential configured,
   and the backend rejects the general credential for a decision
   (intended-principal enforcement, F4 above).
4. A mutation against a stopped backend reports outcome-unknown
   or unreachable truthfully and creates no duplicate on retry
   after state is checked.
5. Forgot-password reset is single-use; old password fails, new
   password works; sessions from before reset are invalid.

Manual provider items (Vercel/Render/GoDaddy env-name presence,
canonical project/scope, deployed SHA) are Buchiki/Divya to verify
read-only and report names only; Gill makes no manual provider
change.
