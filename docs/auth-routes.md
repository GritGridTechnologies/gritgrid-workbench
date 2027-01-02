# Workbench auth route inventory

Status key: Implemented = in PR #12 branch; Deployed = live on
workbench.gritgrid.in (main `ff3325c` at 2026-12-22 owner test — PR #12
is draft/unmerged, so none of the PR #12 auth UI is live yet);
E2E = verified end-to-end against production (all pending release gates:
GPT re-review, migration, seed, Resend domain + email e2e, owner retest).

| Flow | Route(s) | Implemented | Deployed | E2E |
|---|---|---|---|---|
| Login (password -> emailed OTP) | `/login`, `POST /api/auth/login`, `POST /api/auth/login/otp` | Yes | No (live main has password-only login, no signup/forgot links; `/signup` 404 verified 2026-12-22) | No |
| Sign-up + email OTP verify | `/signup`, `POST /api/auth/signup`, `POST /api/auth/signup/verify`, `POST /api/auth/signup/resend` | Yes (chosen password hashed, Unverified -> OTP -> Pending/PENDING_APPROVAL, no session pre-approval; OTP purpose persisted migration 0003) | No | No |
| Owner approval (queue only; bearer email links retired #77) | `/pending`, `GET/POST /api/auth/pending` (either Active owner + step-up password, actor-audited); legacy `/approve` + `POST /api/auth/approve` fail closed with guidance | Yes | No | No |
| OTP resend | `POST /api/auth/login/otp/resend` | Yes | No | No |
| Forced first-login password change | `/login` reset step, `POST /api/auth/change-password` with `purpose: FORCED_FIRST_LOGIN` | Yes (purpose persisted, migration 0002; only after temp password + OTP, re-checked at consumption) | No | No |
| Forgot password request | `/forgot-password`, `POST /api/auth/forgot-password` | Yes (2026-12-22 owner-test fix; generic anti-enumeration response, rate-limited) | No | No |
| Reset password (emailed single-use link, fragment token) | `/reset-password`, `POST /api/auth/change-password` with `purpose: FORGOT_PASSWORD` | Yes (same fix; cross-purpose tokens rejected; sessions invalidated on reset) | No | No |
| Owner bootstrap/recovery | `scripts/seed-owners.mjs` (initial pair only, atomic, insert-only, env-only emails, distinct generated temporary passwords, forced change after OTP; bootstrap authority expires once any OWNER row or governance history exists); later owners only via governance promotion; recovery = forgot-password email link for Active owners | Yes | No (seed not run) | No |

Account lifecycle (owner-confirmed 2026-12-22): sign-up with user-chosen
password (hashed at creation) creates an Unverified account -> single-use
expiring email OTP verification -> Pending (PENDING_APPROVAL), owner
notified only then (every Active OWNER row emailed, no env mailbox) ->
either owner approves in the `/pending` queue with step-up password ->
Active -> login with the chosen password + emailed OTP (no temporary
password/forced change for normal signups) -> seeded owners must change
their temporary password at first login
-> forgot-password emails a 15-minute single-use reset link to Active
accounts only. Reset tokens carry a persisted purpose
(`FORCED_FIRST_LOGIN` vs `FORGOT_PASSWORD`, migration 0002) enforced at
issuance and consumption with account-state re-check. No flow bypasses
owner approval.

## Login-first entry gate

Dashboard pages (`/`, `/dashboard`, `/agents`, `/approvals`, `/artifacts`,
`/ceo`, `/pending`, `/providers`, `/tasks`, `/workflows`) require a real
server-side session before the page renders: `middleware.ts` redirects
signed-out requests to `/login?next=<original path>`, and a presented
`gg_session` cookie is verified against `GET /api/auth/session`
(hashed-token DB lookup, Active account, expiry) — cookie presence alone
never grants entry, and any verification failure fails closed to
`/login`. Only `/login`, `/signup`, `/forgot-password`,
`/reset-password` and `/approve` are reachable signed out; none of them
issues a session by itself. API routes keep their own server-side
session/role checks. There is no guest/dashboard bypass link.

Auth is Workbench-server-side (Neon PostgreSQL user store, bcrypt-12
password hashes, hashed session/OTP/reset tokens, Resend email); the
Render backend (`https://gritgrid-ai.onrender.com`) has no user
login/password/reset endpoints and is reached only through the
authenticated server-side proxy with server-only bearer tokens. No
credentials, OTPs or reset tokens are stored in GitHub, logs, or browser
storage; reset tokens travel in the URL fragment and are single-use,
15-minute, purpose-bound, and invalidate all sessions on use.

## Owner blockers before this can go live (no code substitute)

1. Production env in the hosting provider (values entered by the owner
   there, never in GitHub/chat): `DATABASE_URL`, `WORKBENCH_AUTH_SECRET`
   (>=32 random chars), `RESEND_API_KEY`, `WORKBENCH_EMAIL_FROM` (sender
   on the Resend-verified `gritgrid.in` domain),
   `WORKBENCH_BASE_URL`, `GRITGRID_AI_API_URL=https://gritgrid-ai.onrender.com`,
   `GRITGRID_AI_API_TOKEN`, `GRITGRID_AI_APPROVER_TOKEN`. Without the
   Resend pair, OTP/reset email fails closed and nobody can sign in or
   reset a password.
2. Apply auth migrations (`npm run db:migrate`, schema v8 incl.
   0004 governance + 0005 decision-audit/outbox + 0006 outbox
   claim-fencing/step-up audit + 0007 outbox event identity +
   0008 event-identity check) to the
   production Neon database.
3. Provision the initial owner pair owner-side in one run
   (`scripts/seed-owners.mjs` with both emails in `OWNER_SEED_EMAILS`
   in an owner-controlled terminal; temporary passwords shown once
   there, then forced set-permanent-password after emailed OTP at
   first login). Bootstrap expires once any OWNER row or governance
   history exists, so if an owner already exists the second owner
   must instead sign up, be approved, and be promoted through the
   governance flow (24h cooling-off, audit, notify). The requested
   list is decided whole: any count other than exactly two
   requested emails (single email included), or an existing
   email mixed with new owners, refuses the entire seed without
   consuming bootstrap (no partial single-owner seed); a
   concurrent email claim aborts
   the whole insert.
4. Merge/deploy gate: this stack is draft; production deploy needs the
   usual exact-head review + CI + owner approval. Until then the live
   site does not have this gate or the PR #12+ auth flows.

## Equal-owner governance hardening (#78 successor, draft)

Option C: both owners have identical permission. Demotion still
requires the other owner's countersign plus 24h cooling-off, so the
target can veto by rejecting during cooling-off; a unilateral
kill-switch for a compromised owner is NOT implemented and remains
a GPT/owner policy decision (G-Q2 ratification owed). Within that
model: at most one live owner-change request per target (duplicates
refuse cleanly), sibling live requests are rejected when one
executes, and countersign/execute refuse if initiator/countersigner
is no longer an Active owner. Promotion forces credential rotation
(`must_change_password`) before any session or owner authority.
Step-up FAILED attempts are capped per actor (20/15 min fixed
window, both owners identically; successes release their
reservation and never count), >72-byte input is refused, ids are
strictly shaped (no CR/LF/ANSI), failures are durably audited
with actor+action context, and hitting the cap notifies every
owner naming the acting owner.
`scripts/create-owner.mjs` is retired and refuses unconditionally
(no sole-owner mint remains; mandatory equal-owner pair only).
Bootstrap authority (seed-owners initial pair) expires permanently
once any OWNER row of
any status or any owner-change/audit history exists, with cap-2
counting pending/in-flight promotion reservations, so no operator
script can mint a second or replacement owner outside governance
(initiate, 24h cooling-off, execute, durable audit, notify owners;
demotion additionally countersigned).
Non-secret notification mail uses the durable outbox with a
claim-fenced, backoff-scheduled, attempt-capped retry that
dead-letters at the cap (`retryNotificationOutbox`; owner-change
mail claims first, sends carry a stable idempotency key and a
hard timeout, recipients are notified in parallel). It is NOT
invoked on the governance read, so veto discovery never waits on
a mail provider; a dedicated production cron/operator schedule
remains an owner/Buchiki manual step. Post-commit mail failure
never misreports a committed transition.
Legacy `/approve` reads no token and posts nothing.
