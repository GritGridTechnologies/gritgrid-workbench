# Outbox dead-letter runbook (WB116, draft/disabled)

## What "dead" means

A notification outbox row dead-letters when its retry attempts hit
the cap (or its kind is unknown). Dead rows are not sent and are
not retried automatically. A later event-bound send for the same
event+recipient can resurrect a dead row exactly once (fenced);
otherwise recovery is an operator decision, not an automatic
resend. Dead-lettering never rolls back the committed transition
that produced the mail; the owner notification may simply not
have arrived, which is why alerting exists.

## Alerting (disabled by default)

Dead-letter alerting is **disabled by default**. It fires only
when all of these hold: the retry cron itself is enabled and
authenticated, a retry batch dead-letters at least one row, and
`WORKBENCH_DEAD_LETTER_ALERT_ENABLED` is exactly `true`
server-side. The alert is one structured server log line,
counts only:

```json
{"event":"workbench-outbox-dead-letter-alert","claimed":3,"sent":2,"dead":1}
```

Counts only: never recipient, subject, body, event ids or secret
material in the alert, tickets or chat. External paging/email
alerting is NOT wired; adding any external channel, and enabling
alerting or the cron schedule in production, are provider
changes needing owner approval first. An alert-sink failure does
not fail the retry batch; the response still reports `dead` and
`alerted:false`. WB117: all three counts are validated before
alerting (non-negative safe integers, `dead > 0`, `claimed` within
the bounded batch, `sent + dead <= claimed`); malformed or
inconsistent counts suppress the alert with `alerted:false`.
Unauthenticated or cron-disabled requests never invoke the retry
or the alert sink.

## Triage (operator, read-only first)

1. Confirm scope with counts only, e.g. group outbox rows by
   `status` and `kind`; note `attempts`, `last_reason` category
   and `created_at` age. Do not copy recipient/subject/body into
   GitHub, chat or tickets.
2. Classify: provider outage (many kinds, same window), bad
   recipient/configuration (one kind), unknown kind (code/config
   drift — stop and escalate, do not coerce), or owner-obligation
   rows (owner set could not be derived — check owner accounts
   before anything else).
3. Fix the cause first (provider, configuration, owner set).
   Resending into an unfixed cause just dead-letters again.
4. Recovery options, in order: (a) wait for the event-bound
   resurrection path if a new send for the same event is
   expected; (b) owner-approved manual requeue of named row ids
   after the cause is fixed, one bounded batch, then watch the
   next retry counts; (c) accept non-delivery and record the
   decision. Never bulk-requeue, never edit row content, and
   never apply migrations as part of triage.
5. Verify: next retry batch reports `dead:0` (or the expected
   remainder), alert line stops, and the affected owners confirm
   receipt through a separate channel if the mail mattered.

## Escalation / disable

Escalate to the owner when dead rows include owner-change mail,
when the cause is unknown-kind drift, or when dead counts grow
across consecutive batches. To disable alerting, unset
`WORKBENCH_DEAD_LETTER_ALERT_ENABLED` (or set it to anything
other than exactly `true`); to stop retries, disable
`WORKBENCH_OUTBOX_RETRY_CRON_ENABLED`. Both are provider env
changes: owner approval, names only in GitHub, no secret values.

## External webhook channel (WB119, disabled by default)

An opt-in HTTPS webhook can receive the same counts-only alert
payload. It is disabled unless
`WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_ENABLED` is exactly `true`
and `WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_URL` is a safe https URL
(no embedded credentials, no loopback/private/special-use literal
host) whose hostname exactly matches an entry in
`WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_ALLOWED_HOSTS` (comma list,
no wildcards, subdomains, ports or paths; unset = no webhook).
WB123: the URL must also be canonical -- default https port
only, no query string or fragment (never put a token in the
URL; use the bearer header), no trailing-dot hostname;
WB124: no bare trailing `?`/`#` either (the URL parser
normalises those away, so the raw string is checked);
WB125: the raw URL must already be canonical -- no whitespace,
control or backslash spellings, no dot/empty path segments, and
no percent-encoded (or double-encoded) `?`/`#`/`/`/`\`/`.`
delimiters a downstream decode could revive (ordinary
percent-encoding such as `%20` stays allowed);
optional `WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_TOKEN` is sent as a
bearer header. Redirects are refused and the call times out at
5s; failure reports `alerted:false` and never masks the retry.
Enabling this in any environment, choosing the provider endpoint
and provisioning the token are owner-approved provider changes --
nothing is configured by the code, and the cron route itself
remains disabled/unscheduled until separately approved.
