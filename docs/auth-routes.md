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
| Owner approval (email links + queue) | `/approve`, `/pending`, `POST /api/auth/approve`, `GET /api/auth/pending` | Yes | No | No |
| OTP resend | `POST /api/auth/login/otp/resend` | Yes | No | No |
| Forced first-login password change | `/login` reset step, `POST /api/auth/change-password` with `purpose: FORCED_FIRST_LOGIN` | Yes (purpose persisted, migration 0002; only after temp password + OTP, re-checked at consumption) | No | No |
| Forgot password request | `/forgot-password`, `POST /api/auth/forgot-password` | Yes (2026-12-22 owner-test fix; generic anti-enumeration response, rate-limited) | No | No |
| Reset password (emailed single-use link, fragment token) | `/reset-password`, `POST /api/auth/change-password` with `purpose: FORGOT_PASSWORD` | Yes (same fix; cross-purpose tokens rejected; sessions invalidated on reset) | No | No |
| Owner bootstrap/recovery | `scripts/seed-owners.mjs` (insert-only, env-only emails, distinct generated temporary passwords, forced change after OTP); recovery = forgot-password email link for Active owners, else owner-run seed/DB procedure | Yes | No (seed not run) | No |

Account lifecycle (owner-confirmed 2026-12-22): sign-up with user-chosen
password (hashed at creation) creates an Unverified account -> single-use
expiring email OTP verification -> Pending (PENDING_APPROVAL), owner
notified only then -> owner approves (email link or `/pending` queue) ->
Active -> login with the chosen password + emailed OTP (no temporary
password/forced change for normal signups) -> seeded owners must change
their temporary password at first login
-> forgot-password emails a 15-minute single-use reset link to Active
accounts only. Reset tokens carry a persisted purpose
(`FORCED_FIRST_LOGIN` vs `FORGOT_PASSWORD`, migration 0002) enforced at
issuance and consumption with account-state re-check. No flow bypasses
owner approval.
