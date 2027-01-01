# Non-production E2E auth/email harness

Reproducible end-to-end exercise of the Workbench sign-up / approval /
OTP-login / forced-reset journeys, added in response to the PR #12
review finding that email and auth were only unit-tested with mocks
and no signup-to-login journey had ever been executed.

## Run it

```bash
npm ci
npm run test:e2e
```

No environment variables, credentials, network access, or external
services are required. Expected: **8 tests, 8 pass, 0 fail, 0 skipped**
(Node 24; the script uses `--experimental-transform-types` because
`lib/auth-server.ts` uses a TypeScript parameter property).

## How it works

`tests/e2e/auth-email.e2e.test.ts` imports the **real**
`lib/auth-server.ts` (with real `lib/auth-flow.ts`,
`lib/auth-schema.ts`, `lib/email-core.ts`, real bcrypt, real HMAC OTP
hashing and approval-token signing) under plain Node. Only three seams
that cannot exist outside the deployed app are substituted, via Node
module-customisation hooks (`tests/e2e/module-hooks.mjs`):

| Production seam | Harness substitute |
| --- | --- |
| Neon HTTP transport (`@neondatabase/serverless`) | Disposable in-process Postgres (PGlite WASM) with the canonical migrations `0001_auth_schema` + `0002_password_reset_purpose` applied; every query runs as real SQL |
| Resend HTTPS API | Mocked global `fetch` capturing `{from, to, subject, text}`; any other URL fails the test |
| `next/headers` cookies | In-process cookie jar the test can assert on |
| `server-only` marker | No-op |

All configuration values are fake test fixtures (`example.test`
addresses, a fake Resend key that is never sent anywhere, a
`DATABASE_URL` that is never dialled).

## Journeys covered (8 tests)

1. **Seeded-owner provisioning** — the initial equal-owner pair is
   created atomically by the production bootstrap insert from a
   zero-owner, zero-history state, both `OWNER`/`Active` with
   `must_change_password`; a further seed mint then refuses
   (bootstrap expired) and a rerun plan is a no-op. Drives the
   exported `scripts/owner-provisioning.mjs` helpers and the
   identical production SQL the seed CLI runs (the CLI itself is a
   top-level script and is not imported).
2. **Sign-up** — creates a `Pending` EMPLOYEE, emails the owner signed
   approve/reject links, pending login fails generically, duplicate
   sign-up creates no second row and sends no second owner email.
3. **Approval** — signed approve link activates the account, sends the
   acceptance email, and both links are single-use afterwards.
4. **OTP login** — password + emailed 6-digit code issues a session
   cookie and sends the login notification; wrong code, resend inside
   cooldown, and code replay all fail; no session before OTP succeeds.
5. **Rejection** — signed reject link rejects, sends the rejection
   email, and rejected/unknown logins are indistinguishable.
6. **Forced reset** — seeded owner with temporary password + OTP gets
   **no session** until a different permanent password is set; reset
   challenge is single-use; temporary password is dead afterwards;
   permanent password + OTP logs in as `OWNER`.
7. **Expired OTP** — a challenge past its TTL is rejected (test-only
   clock manipulation of `expires_at`).
8. **Email failure** — provider 500s fail closed: login errors and the
   OTP challenge is consumed, never left usable.

## What this does NOT prove

- **Real Resend delivery**: domain verification for the sender domain,
  the sending-only API key's permissions, deliverability, and actual
  inbox arrival of OTP/approval/rejection mail. The transport is a
  fetch capture; only payload construction and failure handling are
  exercised. A live send to owner-controlled inboxes is still required.
- **Neon transport / production migration**: PGlite is a real Postgres
  engine, but Neon's HTTP transport, connection behaviour, and the
  production database state are not exercised. Production migration
  remains an owner-controlled step (`docs/auth-schema-migration.md`).
- **Deployed app behaviour**: Next.js routing, the Vercel deployment,
  production env values in Divya's Vercel project
  (`workbench.gritgrid.in`), and authenticated dashboard data-load are
  untouched. The owner signed-in retest is still required.
- **Seed CLI end-to-end**: the harness mirrors the seed's insert
  contract; it does not execute `scripts/seed-owners.mjs` itself, and
  no production seed has been run.
