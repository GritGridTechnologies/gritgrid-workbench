# GritGrid Workbench

Internal employee workbench for GritGrid Technologies.

## Workbench authentication

The Workbench uses server-side Neon PostgreSQL sessions. Copy `.env.example` to `.env.local` and set:

- `DATABASE_URL`: Neon PostgreSQL connection string.
- `GRITGRID_AI_API_URL`: FastAPI workforce URL, such as `https://gritgrid-ai.onrender.com`.
- `GRITGRID_AI_API_TOKEN`: server-only general bearer token (backend shared `API_AUTH_TOKEN`); structurally cannot resolve approvals.
- `GRITGRID_AI_APPROVER_TOKEN`: server-only token for the named backend principal `workbench-approver` (in backend `API_PRINCIPAL_TOKENS`); used solely for exact `POST approvals/{id}/approve|reject` proxy calls after an OWNER session check. Never `NEXT_PUBLIC_`; if unset, decisions fail closed (503, no fallback to the general token).

Create the first owner account from a shell with credentials supplied only through environment variables:

```powershell
$env:DATABASE_URL = "..."
$env:OWNER_NAME = "Your Name"
$env:OWNER_EMAIL = "you@gritgrid.in"
$env:OWNER_PASSWORD = "use-a-strong-password"
pnpm create-owner
```

Sign in at `/login`. Passwords are bcrypt-hashed, and sessions use opaque HTTP-only cookies with an eight-hour expiry. Sign out deletes the database session and clears the cookie. The AI proxy validates that session server-side and allows ordinary workforce mutations only for `OWNER` and `MANAGER` accounts, and approval decisions only for `OWNER` accounts (MANAGER/EMPLOYEE are rejected before any upstream request). The canonical workforce metrics contract is `GET /workforce/status`; there is no `/workforce/metrics` route.

## Sign-up, owner approval, and email OTP

- `/signup` creates a `Pending` EMPLOYEE account. The response is always
  generic (it never reveals whether an email already exists). Pending and
  Rejected accounts cannot sign in.
- The owner is emailed signed, single-use, 7-day approve/reject links, and can
  also decide in-app at `/pending` (OWNER session required). Approval emails
  the user; rejection emails the user too.
- Every sign-in for an Active account requires password **plus** a 6-digit
  code emailed to the user (hashed at rest, 10-minute expiry, max 5 attempts,
  60-second resend cooldown). A login notification email is sent after a
  successful sign-in. If email is not configured, sign-in fails closed.

Required server-only env vars (set in Vercel Production, never commit values):

- `RESEND_API_KEY` and `WORKBENCH_EMAIL_FROM` (verified Resend sender)
- `WORKBENCH_OWNER_EMAIL` (where approval requests are sent)
- `WORKBENCH_AUTH_SECRET` (long random string; signs approval links)
- `WORKBENCH_BASE_URL` (e.g. `https://workbench.gritgrid.in`)

Owner accounts are seeded from env only (idempotent, unique password per
owner, rotate anything ever shared in chat):

```bash
DATABASE_URL=... OWNER_SEED_EMAILS="a@example.com,b@example.com" \
OWNER_SEED_PASSWORD_1=... OWNER_SEED_PASSWORD_2=... \
node scripts/seed-owners.mjs
```
