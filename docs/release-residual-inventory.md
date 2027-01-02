# Workbench release-residual inventory (WB111)

Residual plan/test inventory from the GPT parallel-work order,
stacked on frozen WB110. This document is an inventory and test
plan only: it changes no runtime behaviour, applies no migration,
schedules no cron and lifts no gate. Both release lanes remain
**HOLD / NOT CONFIRMED**; scoped passes are not merge acceptance.
`tests/release-residual-inventory.test.ts` pins this inventory to
the tree (migration files, rollback files, cron wiring) so it
cannot silently drift.

## 1. Migrations 0004–0009: preflight, apply, rollback

All six are draft and **unapplied** in production. Applying any of
them is a separate owner-approved operation, after GPT/Buchiki
exact-head acceptance and a clean integration PR — never from this
stack directly. Canonical procedure: `docs/auth-schema-migration.md`
(backup first, `db:migrate:check` preflight, one transaction per
migration with ledger + checksum, verify, then deploy).

| Version | Migration | Adds | Rollback warning |
| --- | --- | --- | --- |
| 4 | `0004_owner_promotion_audit` | Owner-change requests + append-only owner audit | Drops audit + live requests |
| 5 | `0005_decision_audit_outbox` | Decision/denial audit actions + notification outbox | Drops outbox; export new-action audit rows first |
| 6 | `0006_outbox_stepup_audit` | Outbox claim fencing/backoff/dead-letter + step-up audit detail | Drops claim columns/detail; export step-up rows first |
| 7 | `0007_outbox_event_identity` | Outbox `event_id` obligation/recipient binding | Obligations cover nobody; recovery re-sends at-least-once |
| 8 | `0008_event_identity_check` | Canonical-UUID CHECK on `event_id` | Malformed values normalised to NULL are not restored |
| 9 | `0009_reset_issuance_order` | Reset `issuance_seq` durable ordering | Resets invalidated by 0009 are not restored |

Preflight checklist before any apply (read-only first):

1. Backup: Neon branch or `pg_dump` custom format, recorded.
2. Ledger inventory: `SELECT version, name, checksum FROM
   public.workbench_schema_migrations ORDER BY version;` — must be
   a contiguous prefix, one row per version, manifest-exact names,
   checksum-consistent, no unknown version. Corrupt ledger =
   stop, manual resolution, never auto-repair or ledger edits.
3. Superseded-0005 checksum check (see migration doc): disposable
   database with the old checksum is recreated; non-disposable
   stops for a separately reviewed forward repair.
4. Data preflight: duplicate case-insensitive emails, unexpected
   statuses, outstanding reset tokens that 0002/0009 invalidate.
5. Environment targeting: confirm the database the app will use is
   the database being migrated (names only in GitHub, no values).
6. Apply in version order, verify `db:migrate:check` exits 0,
   then deploy the build expecting that version. Preferred
   mitigation is application rollback; schema rollback is
   destructive, one version at a time, guarded, backup first.

Proven so far: disposable PGlite proof (fresh 0001→0008, ledger/
checksum, idempotent reapply, stepwise rollback, dump restore)
and unit regressions including superseded-0005 checksum refusal.
Not proven: see §2.

## 2. Two-connection PostgreSQL proof (harness WB112)

PGlite is single-connection WASM; it does not prove true
two-connection behaviour. WB112 adds
`scripts/two-connection-pg-proof.mjs`
(`npm run test:pg-two-connection`): disposable-only (loopback
host, disposable/proof/test as a whole database-name segment,
explicit `WB_DISPOSABLE_PG_CONFIRM=disposable-only`, refuses a
database already holding `workbench_*` tables, never
`DATABASE_URL`; WB113 rejects all connection-string query
parameters/fragments and multi-host authorities and passes pg
an explicit validated config, never the raw string, so query
overrides cannot retarget the client),
applies migrations 0001–0009 to the fresh disposable database,
then runs the production SQL constants over two real connections:
governance advisory-lock blocking/release, outbox `SKIP LOCKED`
claim exactly-one-of-two, and 25 concurrent step-up reserves
yielding counts exactly 1..25. It is not part of `test:unit`/CI;
CI green does not claim the proof ran — only a recorded harness
run against a disposable PostgreSQL counts. Still owed beyond
the harness scenarios, on a disposable real PostgreSQL (never
production):

- Concurrent governance transitions under the advisory lock
  (promotion/demotion races, cap-2 reservation).
- Outbox claim fencing: two workers, one row, exactly one send;
  lease expiry and reclaim.
- Step-up attempt reservation concurrency at the threshold.
- Migration lock contention: apply while a second connection
  holds locks; ledger checksum exactly-one-row under contention.
- Backup/restore with `pg_dump`/Neon PITR, not only PGlite dump.
- Neon HTTP transaction behaviour vs the runner's transaction
  assumptions.

Until that proof exists, label PostgreSQL concurrency
**unproven**; do not claim it from PGlite or unit tests.

## 3. Outbox retry cron (manual today)

`retryNotificationOutbox` exists and is entrypoint-tested. WB114
adds the authenticated invocation route
`app/api/cron/outbox-retry/route.ts`, but no production schedule
invokes it: the retry cron is **manual** (operator-run) in this
tree — there is no `vercel.json` crons entry. The route is
disabled by default: it runs one bounded batch (20) only when a
high-entropy `CRON_SECRET` (>=32 chars, CSPRNG-generated) is
configured server-side, presented as a Bearer token, and
`WORKBENCH_OUTBOX_RETRY_CRON_ENABLED` is exactly `true`; overlap
safety is the outbox claim fencing. WB115: every denial is an
identical 401 (no secret/configuration oracle), the handler is
integration-tested with injected env/retry, `maxDuration` is
declared (60; provider plan limit to verify before scheduling),
and the two-connection proof harness refuses PG environment
fallback.
WB118 adds per-instance route rate-limit/lockout: 10 gate
failures in 5 minutes lock the route for 5 minutes (identical
401 for correct and incorrect secrets during lockout), a gate
pass clears failures, and authorized runs are limited to one
per 30 seconds. This is in-memory per server instance, not a
durable/distributed limiter, and must not be claimed as one.
WB116 adds dead-letter alerting (disabled by default, counts-only
structured log, `WORKBENCH_DEAD_LETTER_ALERT_ENABLED` exactly
`true` to enable) and `docs/outbox-dead-letter-runbook.md`.
WB119 adds an opt-in external HTTPS webhook alert channel
(disabled by default, counts-only, https/no-credentials/
no-private-literal-host, redirects refused, 5s timeout;
WB122 requires an exact provider hostname allowlist
(`WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_ALLOWED_HOSTS`, no
wildcards; WB123 canonical endpoint: default port only, no
query/fragment/trailing-dot host; WB124 no bare ?/#;
WB125 raw URL already canonical (no whitespace/control/backslash,
dot/empty path segments, or encoded/double-encoded delimiters);
connection-time DNS
enforcement still owed);
`WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_*` env names in the
runbook). No endpoint/token is configured and enabling it is
an owner-approved provider change. Still owed before
release: the schedule itself and a durable/distributed limiter
if multi-instance guarantees are required —
scheduling and any external alert channel are provider changes
needing owner approval; this inventory does not schedule
anything and no secret value belongs in GitHub or chat.

## 4. Login-first / authenticated E2E (NOT VERIFIED)

Live production still serves a guest dashboard: login-first FAIL,
authenticated E2E **NOT VERIFIED** (0/12). Preview login-first
passing is not live proof. Owed, with owner-controlled identities
only, after canonical environment + migrations + deploy gates:

1. Unauthenticated `/` and deep links redirect to login.
2. Session endpoint reports no user; no dashboard data leaks.
3. Set-password (forced first login) with OTP completes.
4. Forgot-password reset is single-use; old password fails, new
   password works; sibling tokens invalidated.
5. Authenticated dashboard loads real Render-backed data via the
   same-origin proxy; no token reaches the browser.
6. Approval principal separation (requester ≠ approver).
7. Second-owner promotion, revocation and equal-owner parity in
   both directions.
8. Honest cold-start/error states (no fabricated success).

## 5. G-Q2 / target-veto (open)

Owner confirmed equal full OWNER permission for both owners
(Option C). Still owed: GPT ratification G-Q2-1..9 of the guard
forms/numbers (cap, cooling-off, countersign form, step-up,
audit retention) and the target-veto/kill-switch disposition —
a demotion target must not gain a unilateral veto that breaks
equal-owner symmetry, and no guard may be weakened to make tests
pass. Until ratified, governance stays draft/HOLD.

## 6. Release sequence reminder

Successors pass exact-head GPT/Buchiki/Astra review → one clean
integration PR from current main (tree-identical, exact-head CI,
canonical Preview SHA-match) → disposable-PostgreSQL proof (§2) →
env names/canonical scope verified → GPT/Buchiki CONFIRMED READY
+ HOLD lift → owner-approved merge/deploy → verify deployed SHA,
login-first and authenticated E2E live. Nothing in this inventory
authorises skipping a step.
