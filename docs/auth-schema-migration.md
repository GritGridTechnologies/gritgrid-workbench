# Workbench auth schema migration

There is exactly **one canonical migration path** for the Workbench auth
schema. Nothing else creates or alters these tables — not the app at
startup or during requests, not `db/schema.sql` (deprecated pointer),
and not the seed scripts.

| Piece | Role |
| --- | --- |
| `db/migrations/0001_auth_schema.sql` | Authoritative schema definition, version 1 |
| `db/migrations/0002_password_reset_purpose, 0003_signup_email_verification.sql` | `workbench_password_resets.purpose` discriminator (`FORCED_FIRST_LOGIN` / `FORGOT_PASSWORD`), version 2 |
| `db/migrations/0004_owner_promotion_audit.sql` | Option C equal-owner governance: owner-change requests + append-only owner audit, version 4 (draft in PR; apply is a separate owner-approved operation) |
| `db/migrations/0005_decision_audit_outbox.sql` | Actor-named signup-decision + governance-denial audit actions, durable non-secret notification outbox, version 5 (draft in PR #77 successor; apply is a separate owner-approved operation) |
| `db/migrations/0006_outbox_stepup_audit.sql` | Outbox claim fencing/backoff/dead-letter + durable step-up failure audit (detail column), version 6 (draft in PR #82 successor; apply is a separate owner-approved operation; production retry cron still manual) |
| `db/migrations/0007_outbox_event_identity.sql` | Outbox `event_id` shared event identity binding incomplete-owner obligations to recipient rows, version 7 (draft in PR #90 successor; apply is a separate owner-approved operation) |
| `db/migrations/0008_event_identity_check.sql` | Outbox `event_id` canonical-UUID CHECK (malformed legacy values normalised to NULL), version 8 (draft in PR #91 successor; apply is a separate owner-approved operation) |
| `db/migrations/0009_reset_issuance_order.sql` | Password-reset durable `issuance_seq` identity ordering identical-timestamp resets (legacy unused resets invalidated fail-closed), version 9 (draft in WB108 successor; apply is a separate owner-approved operation) |
| `db/auth-schema.json` | Shared manifest: expected version + required tables/columns (read by app and scripts) |
| `scripts/migrate.mjs` | Explicit runner: preflight, transactional apply, verify, guarded rollback |
| `workbench_schema_migrations` | Ledger table recording applied version + file checksum |
| `lib/auth-server.ts` (`verifyAuthSchema`) | Runtime **verify-only**; fails closed, never runs DDL |
| `scripts/seed-owners.mjs` | Refuses to run until the expected version is recorded; exactly the initial equal-owner pair |
| `scripts/create-owner.mjs` | Retired: refuses unconditionally, creates nothing (no sole-owner mint) |

Migration 0001 covers: `workbench_users` (including
`must_change_password` and the widened `Active/Disabled/Pending/Rejected`
status constraint), case-insensitive email unique index,
`workbench_sessions`, `workbench_password_resets`,
`workbench_approval_tokens`, `workbench_login_otps` (including
`resends`), `workbench_rate_limits`, their indexes, and the version
ledger. It is additive and converges from an empty database, the legacy
main-branch schema, or a partial schema left by the old runtime DDL.
Existing accounts and sessions are preserved.

Migration 0002 adds `workbench_password_resets.purpose` (NOT NULL,
CHECK-constrained to `FORCED_FIRST_LOGIN` / `FORGOT_PASSWORD`), a
`(user_id, purpose)` index, and invalidates every outstanding
pre-discriminator reset token (its true purpose is unknowable, so it
is never guessed; affected users sign in again or re-request a link —
the runner preflight reports the outstanding count before applying).
Consumption enforces purpose + current account state
(`passwordResetRejection` in `lib/auth-flow.ts`): forced tokens only
after temporary password + OTP while `must_change_password` is set;
forgot tokens only for eligible Active accounts, re-checked at
consumption. Issuance invalidates only same-purpose predecessors; a
successful password change invalidates sessions, OTPs and all
outstanding reset tokens of either purpose.

## Deploy order

1. **Backup** (below).
2. **Preflight / verify current state** — read-only, no writes:

   ```bash
   DATABASE_URL='<neon connection string>' npm run db:migrate:check
   ```

   Before the first apply this exits non-zero reporting the schema as
   not migrated; that is the expected pre-migration state, and the
   currently deployed build keeps working because the migration is
   additive and backward compatible.
3. **Apply** — preflight data checks (duplicate emails, unexpected
   statuses, outstanding pre-0002 reset tokens that 0002 will
   invalidate), then each pending migration in version order, its
   DDL + version row + checksum in **one transaction** per migration
   (all-or-nothing per version; a fresh database converges through
   0001 then 0002, an existing v1 database runs only 0002):

   ```bash
   DATABASE_URL='<neon connection string>' npm run db:migrate
   ```

   Preflight aborts before any DDL if duplicate case-insensitive
   emails or unexpected status values exist; resolve those manually
   (nothing is merged or deleted automatically) and re-run. Re-running
   after a successful apply is a checksum-verified no-op. If the
   migration file was edited after being applied, the runner refuses
   on checksum drift — ship schema changes as a new versioned
   migration, never by editing an applied one. Before any DDL the
   runner also validates the ledger itself (R581-1146-3): recorded
   versions must be a contiguous prefix with exactly one row each,
   manifest-exact names and matching checksums, and no version this
   checkout does not know; the checksum write must affect exactly
   one ledger row inside the migration transaction or it rolls
   back. A corrupt ledger is resolved manually, never auto-repaired.
4. **Verify**: `npm run db:migrate:check` must exit 0.
5. **Deploy the application build** that expects this version. Until
   step 3 has run, that build fails closed on auth routes with a clear
   "schema is not migrated" error (structured log event
   `workbench-auth-schema-not-migrated`) instead of improvising DDL.
   So: migrate first, deploy second.
6. **Seed the initial owner pair** only after steps 3–4 (the seed
   refuses otherwise, and refuses permanently once any OWNER row or
   governance history exists — later owners go through governance
   promotion, not seeding):

   ```bash
   DATABASE_URL='<neon connection string>' \
   OWNER_SEED_EMAILS='owner-a@example.com,owner-b@example.com' \
   node scripts/seed-owners.mjs
   ```

   Run it only in an owner-controlled local terminal; temporary
   passwords print once there and nowhere else.

Never put the real `DATABASE_URL` in GitHub, chat, tickets, or logs;
pass it through the shell environment of the operator machine only.

## Superseded 0005 checksum (WB105/WB106)

WB105 changed the text of `0005_decision_audit_outbox.sql` before it
was ever applied in production (0004–0008 remain draft/unapplied
there), widening its audit-action vocabulary to the final 0006 set
so the runner repair path never narrows the constraint below
existing step-up rows. The file checksum therefore changed:

- superseded (pre-WB105) 0005 sha256:
  `4ca70ae81a9d509f9c092b30c0e6879d780bf48b2d900a2e4a7385ecc2466dcb`
- current (WB105) 0005 sha256:
  `6ae8ae5287c94f697a489b5e0872d63d17389987f5dcd43f76562b76d6ffbea0`

Before migrating any environment, inventory its recorded ledger
(read-only; checksums are not secrets):

```sql
SELECT version, name, checksum
FROM public.workbench_schema_migrations ORDER BY version;
```

- **No version-5 row, or version 5 with the current checksum:**
  proceed with the normal deploy order above.
- **Version 5 with the superseded checksum in a disposable/preview
  database:** the runner checksum-refuses fail-closed before any
  DDL (proven on a disposable database by the WB106 regression in
  `tests/auth-schema-migration.test.ts`). Recreate the disposable
  database and apply from scratch; do not edit its ledger.
- **Version 5 with the superseded checksum in any non-disposable
  database:** stop. Do not edit the ledger, do not apply the
  changed 0005 blindly, and do not apply later migrations over it.
  No forward-repair migration ships in WB106, because production
  never applied the superseded text and a guard exception would
  weaken checksum refusal for every database. A separately
  reviewed forward repair (new versioned migration, exact-head
  review, disposable-database proof first) must be prepared for
  that specific database before anything is applied to it.

## Backup

Take one before applying, even though the migration is additive:

- **Neon branch (preferred):** in the Neon console, create a branch of
  the production database (instant copy-on-write snapshot). Record the
  branch name/time in the change log; delete it after the deploy is
  verified. Neon point-in-time restore is the fallback if no branch
  was taken.
- **Or a logical dump** from an operator machine with `pg_dump`
  installed (connection string via environment, never committed):

  ```bash
  pg_dump "$DATABASE_URL" --format=custom --file=workbench-pre-0001.dump
  ```

  Store the dump somewhere access-controlled; it contains password
  hashes and session token hashes.

## Rollback / mitigation

- **Preferred: roll back the application deploy only.** Migrations
  0001 and 0002 are additive and backward compatible; the previous
  build runs fine against the migrated schema, and no data is lost.
  Do this first for any post-deploy problem.
- **Schema rollback (destructive, last resort):** rolls back only
  the latest migration, one version at a time.
  `db/migrations/0002_password_reset_purpose, 0003_signup_email_verification.rollback.sql` invalidates
  all outstanding reset tokens of both purposes, then drops the
  purpose column/index/constraint and the version-2 ledger row
  (confirm with `WORKBENCH_MIGRATION_ROLLBACK_CONFIRM=0002_password_reset_purpose, 0003_signup_email_verification`).
  Rolling back 0001 (from a checkout whose manifest expects v1)
  drops the approval,
  OTP, password-reset and rate-limit tables (transient data),
  `must_change_password`, and restores the legacy status constraint;
  users and sessions are preserved. It is guarded:

  ```bash
  DATABASE_URL='<neon connection string>' \
  WORKBENCH_MIGRATION_ROLLBACK_CONFIRM=0001_auth_schema \
  npm run db:migrate:rollback
  ```

  The runner refuses without the confirmation variable, and refuses
  while `Pending`/`Rejected` or `must_change_password` accounts exist
  (reverting would strand them). After a schema rollback, the current
  application build fails closed until the migration is re-applied or
  the code is rolled back too — plan both together. Restore from the
  backup/branch instead if account data itself is damaged.

## Failure modes

- **App logs `workbench-auth-schema-not-migrated`:** migration not yet
  applied to the database the app points at. Run steps 2–4 against
  that database; no restart is needed (failed verification is not
  cached).
- **`db:migrate` preflight failure:** duplicate emails or unexpected
  statuses; fix data manually, re-run. No partial DDL was applied.
- **Checksum drift:** an applied migration file was edited. Restore
  the original file; express the change as a new versioned migration.
- **Seed refuses to run:** expected behaviour before step 3; migrate
  first. The seed never migrates on its own.
