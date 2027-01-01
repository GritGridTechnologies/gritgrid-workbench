# GritGrid Workbench

Internal employee workbench for GritGrid Technologies.

## Workbench authentication

The Workbench uses server-side Neon PostgreSQL sessions. Copy `.env.example` to `.env.local` and set:

- `DATABASE_URL`: Neon PostgreSQL connection string.
- `GRITGRID_AI_API_URL`: FastAPI workforce URL, such as `https://gritgrid-ai.onrender.com`.
- `GRITGRID_AI_API_TOKEN`: server-only general bearer token (backend shared `API_AUTH_TOKEN`); structurally cannot resolve approvals.
- `GRITGRID_AI_APPROVER_TOKEN`: server-only token for the named backend principal `workbench-approver` (in backend `API_PRINCIPAL_TOKENS`); used solely for exact `POST approvals/{id}/approve|reject` proxy calls after an OWNER session check. Never `NEXT_PUBLIC_`; if unset, decisions fail closed (503, no fallback to the general token).

Dashboard ↔ backend (Render) link — names only, never commit or share values.
Manual provider changes are Buchiki's to verify; this repo only documents
the contract:

- Workbench (Vercel) server-only: `GRITGRID_AI_API_URL` (backend https
  origin), `GRITGRID_AI_API_TOKEN`, `GRITGRID_AI_APPROVER_TOKEN`.
- Backend (Render) counterparts: `API_AUTH_TOKEN` (must match
  `GRITGRID_AI_API_TOKEN`), `API_PRINCIPAL_TOKENS` (must contain the
  `workbench-approver` principal matching `GRITGRID_AI_APPROVER_TOKEN`,
  distinct from the shared token), and `ENVIRONMENT=production`.
- Fail-closed semantics: in production (`NODE_ENV=production`) a missing
  `GRITGRID_AI_API_TOKEN` returns a named 503 config diagnostic before
  forwarding — protected requests are never sent unauthenticated.
  Tokenless local development is allowed. Public `GET /health` is exempt
  and carries no credential; a health body reporting `status: degraded`
  or `database: not_configured` is shown as degraded, not healthy.
- Any post-forward mutation 5xx or upstream 408 (whatever its
  detail), ambiguous
  timeout/network failure, or invalid/empty/null JSON 2xx is reported as
  outcome-unknown — check persisted state, do not resubmit blindly.
  Definitive 204/205 no-content responses succeed without a body.
  Pre-forward configuration failures (missing/equal tokens, invalid or
  non-HTTPS-public `GRITGRID_AI_API_URL` in production) stay named 503
  config diagnostics and are never forwarded. The production URL guard
  is a literal-host check (single-label/reserved/private/embedded-IP
  hosts rejected); it cannot detect a public DNS name that resolves or
  rebinds to a private address — the configured origin remains
  operator-controlled.
- An upstream 403 on an approval decision returns a 502 backend-auth
  diagnostic naming `GRITGRID_AI_APPROVER_TOKEN` / `API_PRINCIPAL_TOKENS`;
  a backend 503 principal/auth configuration error is reported as a
  backend (Render) configuration problem, not a Workbench env problem.

Database schema is managed by explicit, versioned migrations (0001 auth schema, 0002 reset-token purpose discriminator, 0003 signup-verify OTP purpose) — the
app and seed scripts never create or alter tables, and fail closed
until the expected schema version is recorded. Apply it before
deploying a build that expects it, then verify:

```bash
DATABASE_URL='<neon connection string>' npm run db:migrate
DATABASE_URL='<neon connection string>' npm run db:migrate:check
```

Preflight, backup, deploy order and rollback/mitigation:
[docs/auth-schema-migration.md](docs/auth-schema-migration.md).

Provision the initial equal-owner pair (after the migration above)
from an owner-controlled terminal, with both owner emails supplied
only through environment variables (names only here; never commit
values). Exactly two emails are required: a single-email seed is
refused and does not consume bootstrap, and `create-owner` is
retired (it refuses and creates nothing) so no sole-owner mint
remains. Temporary passwords are generated during the seed, shown
once in that terminal, and must be changed at first login:

```powershell
$env:DATABASE_URL = "<set in terminal only>"
$env:OWNER_SEED_EMAILS = "owner-a@example.com,owner-b@example.com"
$env:OWNER_SEED_NAMES = "Owner A,Owner B"
pnpm seed-owners
```

Sign in at `/login`. Passwords are bcrypt-hashed, and sessions use opaque HTTP-only cookies with an eight-hour expiry. Sign out deletes the database session and clears the cookie. The AI proxy validates that session server-side and allows ordinary workforce mutations only for `OWNER` and `MANAGER` accounts, and approval decisions only for `OWNER` accounts (MANAGER/EMPLOYEE are rejected before any upstream request). The canonical workforce metrics contract is `GET /workforce/status`; there is no `/workforce/metrics` route.

## Sign-up, owner approval, and email OTP

- `/signup` collects a name, email and a password chosen by the user
  (bcrypt-hashed at creation; no temporary password or forced change for
  normal signups) and creates an `Unverified` EMPLOYEE account. The
  response is always generic (it never reveals whether an email already
  exists). Unverified, Pending and Rejected accounts cannot sign in and
  get no dashboard session or protected API access.
- The user verifies their email with a single-use, expiring 6-digit
  signup OTP (`SIGNUP_VERIFY` purpose, migration 0003). Only after
  verification does the account become `Pending` (`PENDING_APPROVAL`);
  no session is issued at verification.
- Only then is the owner notified: signed, single-use, 7-day approve/reject
  links by email, or in-app at `/pending` (OWNER session required). Every
  signup requires explicit OWNER approval. Approval emails the user, who
  then signs in with the password chosen at signup; rejection emails the
  user too.
- Every sign-in for an Active account requires password **plus** a 6-digit
  code emailed to the user (HMAC-hashed at rest with the server secret,
  10-minute expiry, max 5 attempts counted atomically, max 3 resends that
  neither reset attempts nor extend expiry, 60-second resend cooldown). A login notification email is sent after a
  successful sign-in. If email is not configured, sign-in fails closed.

Required server-only env vars (set in the production Vercel project that hosts
`workbench.gritgrid.in`, Production environment; never commit values, never
put Resend credentials in GitHub or Render — email is sent server-side by
this Vercel app only):

- `RESEND_API_KEY` — Resend API key with **sending access only**, restricted
  to the `gritgrid.in` domain if the Resend plan supports domain restriction.
- `WORKBENCH_EMAIL_FROM` — sender on the verified `gritgrid.in` domain in
  Resend, e.g. `GritGrid Workbench <no-reply@gritgrid.in>` or
  `GritGrid Workbench <auth@gritgrid.in>` (owner chooses the exact address).
  Domain verification: in the Resend dashboard confirm `gritgrid.in` shows
  Verified; if not, add the SPF/DKIM DNS records Resend lists for the domain
  at the DNS host and wait for verification before relying on delivery.
- `WORKBENCH_OWNER_EMAIL` (where approval requests are sent)
- `WORKBENCH_AUTH_SECRET` (at least 32 random characters; signs approval
  links and keys the OTP HMAC — rotating it invalidates outstanding links/codes)
- `WORKBENCH_BASE_URL` (e.g. `https://workbench.gritgrid.in`)
  Required, no default: must be a bare origin (production: https,
  dotted hostname, no userinfo/path/query/fragment). The same
  validator guards middleware session verification and emailed
  reset/approval token links; an invalid value fails closed and
  no token link is minted or sent.

Email failure semantics: one bounded retry on provider 5xx/network errors;
failures are logged as structured events (kind/reason only — never API keys,
OTPs, tokens, recipients, or bodies) and surfaced to the caller. Secret-bearing
mail is not queued in the database (no live secrets at rest).

Owner bootstrap is initial-pair-only, atomic, insert-only and
idempotent: `seed-owners` creates the two equal owners in one
statement only from a zero-owner, zero-governance-history state, and
bootstrap authority then expires permanently. Once any OWNER account
(any status) or any owner-change/audit history exists, seeding
refuses and creates nothing — a second or replacement owner must go
through the governance flow (initiate, 24h cooling-off, execute,
durable audit, notify owners), never an operator script. The
original requested list is decided whole: any count other than
exactly two requested emails (a single email included), or an
already-existing email mixed with new owners, refuses the entire
seed without consuming bootstrap (never filtered down to a
partial single-owner seed), and an email claimed concurrently aborts the
whole insert. Existing accounts are preserved exactly: a rerun
whose requested emails all already exist is a safe no-op, and
reruns never reset/overwrite any existing account's password,
role, or status, never promote, and never silently rotate
credentials — recovery requires a separate explicit procedure. Each NEW owner account (emails
from env only, never committed) gets a separate cryptographically random
temporary password generated during the seed, stored only as a bcrypt
hash with `must_change_password = TRUE`. At first login (temporary
password + emailed OTP) no session is issued until the owner sets their
own permanent password (10-72 chars, different from the temporary one);
the temporary password then stops working.

Secure one-time handoff — run ONLY in an owner-controlled local terminal
(never CI or a logged/shared shell). Temporary passwords for newly
created accounts print once to that terminal; hand each to its owner
privately and clear the scrollback. Reruns print no passwords.

```bash
DATABASE_URL=<redacted> \
OWNER_SEED_EMAILS="owner-a@example.com,owner-b@example.com" \
node scripts/seed-owners.mjs
```

The seed refuses to run until the migration above has been applied
(`npm run db:migrate`); it never migrates schema itself.
