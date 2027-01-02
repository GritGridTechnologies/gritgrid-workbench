import {
  NOTIFICATION_OUTBOX_INSERT_SQL, NOTIFICATION_OUTBOX_MARK_SQL,
  NOTIFICATION_OUTBOX_CLAIM_SQL, NOTIFICATION_OUTBOX_FINALIZE_SQL,
  OWNER_OBLIGATION_RECIPIENT, NOTIFICATION_OWNER_COVERED_SQL,
  NOTIFICATION_OWNER_INFLIGHT_SQL,
  NOTIFICATION_OWNER_OBLIGATION_ASSIGN_EVENT_SQL,
  NOTIFICATION_OWNER_OBLIGATION_REQUEUE_SQL, isCanonicalEventId,
  recoverOwnerObligationFlow, isNotificationOutboxKind,
  normalizeRetryLimit, outboxRowIdForEventRecipient,
  NOTIFICATION_OUTBOX_EXISTING_SQL,
  NOTIFICATION_OUTBOX_RESURRECT_DEAD_SQL, sendViaOutboxFlow,
  retryOutboxRowFlow,
} from "./auth-flow.ts"
import type { EmailKind, EmailResult, SendDeps } from "./email-core.ts"

/**
 * WB110 (GPT 8306270964): the ACTUAL outbox server entrypoints
 * (sendViaOutbox / retryNotificationOutbox) live here behind
 * injected DB/provider boundaries so an integration test can
 * invoke the production entrypoint implementations end to end
 * (real outbox SQL + fake provider), not only the shared flows.
 * lib/auth-server.ts instantiates this factory with the real
 * Neon database(), sendEmail, verifyAuthSchema and rate-limit
 * cleanup seams; there is no parallel implementation.
 */
export type OutboxSql = {
  query: (text: string, params: unknown[]) => Promise<unknown[]>
}
export type OutboxEntrypointDeps = {
  database: () => OutboxSql
  sendEmail: (kind: EmailKind, to: string, subject: string,
    text: string, deps?: SendDeps) => Promise<EmailResult>
  listOwnerEmails: () => Promise<unknown[]>
  verifySchema: () => Promise<void>
  cleanup: () => Promise<void>
  randomUUID: () => string
}

export function createOutboxEntrypoints(deps: OutboxEntrypointDeps) {
  /**
   * Durable outbox send for NON-SECRET mail only (owner-change,
   * approval-request, acceptance, rejection): the outbox row is
   * written before the attempt and marked sent/failed after, so a
   * provider failure or crash leaves a retryable record. OTP/reset
   * secret mail never goes through here. Mail failure is reported,
   * never faked, and never rolls back a committed transition.
   */
  async function sendViaOutbox(
    kind: Extract<EmailKind, "approval-request" | "acceptance" | "rejection" | "owner-change">,
    to: string, subject: string, text: string, eventId: string | null = null,
    signal?: AbortSignal,
  ) {
    const sql = deps.database()
    // WB103: event-bound sends use the deterministic event+recipient
    // row id, so a late landing / recovery re-send cannot duplicate.
    const id = eventId ? outboxRowIdForEventRecipient(eventId, to) : deps.randomUUID()
    if (signal?.aborted) return { sent: false, reason: "provider-aborted" }
    // WB109: orchestration (insert / existing-row resolution /
    // central provider-key derivation / fenced mark) lives in
    // sendViaOutboxFlow so initial and retry paths are proven to
    // emit the identical provider key end to end.
    return sendViaOutboxFlow({
      id, kind, recipient: to, boundEventId: eventId,
      insert: async () => (await sql.query(NOTIFICATION_OUTBOX_INSERT_SQL,
        [id, kind, to, subject, text, eventId])) as unknown[],
      readExisting: async () =>
        (await sql.query(NOTIFICATION_OUTBOX_EXISTING_SQL, [id])) as unknown[],
      resurrectDead: async () =>
        ((await sql.query(NOTIFICATION_OUTBOX_RESURRECT_DEAD_SQL,
          [id])) as unknown[]).length === 1,
      send: (idempotencyKey) =>
        deps.sendEmail(kind, to, subject, text, { idempotencyKey, signal }),
      mark: async (status, reason) => (await sql.query(
        NOTIFICATION_OUTBOX_MARK_SQL, [id, status, reason])) as unknown[],
      onUnknown: (reason) => console.error(JSON.stringify({
        event: "workbench-notify-failed", kind, reason })),
      onMarkFenced: () => console.error(JSON.stringify({
        event: "workbench-notify-failed", kind,
        reason: "outbox-mark-fenced" })),
    })
  }

  /**
   * Outbox retry worker (#78 P2-5, #82 successor): claim due
   * pending/failed non-secret mail under a fenced lease (owner-change
   * first, backoff + dead-letter at the cap), resend with the stable
   * outbox idempotency key, finalize fenced by claim token. Each row
   * is isolated: one poison/hung row never blocks the rest, and an
   * unknown kind dead-letters instead of being coerced. NOT invoked
   * from the governance read (a hung provider must not hang veto
   * discovery); scheduling a dedicated production cron/operator run
   * remains an owner/Buchiki manual step.
   */
  async function retryNotificationOutbox(limit = 20) {
    await deps.verifySchema()
    await deps.cleanup()
    const sql = deps.database()
    const claimToken = deps.randomUUID()
    const claimed = (await sql.query(NOTIFICATION_OUTBOX_CLAIM_SQL,
      [normalizeRetryLimit(limit), claimToken])) as Array<{
        id: string; kind: string; recipient: string; subject: string; body: string
      created_at: string; event_id: string | null
      }>
    let sent = 0
    let dead = 0
    await Promise.all(claimed.map(async (row) => {
      try {
        if (row.recipient === OWNER_OBLIGATION_RECIPIENT) {
          // Incomplete-owner obligation (R551F-1): re-derive the
          // current owner set and enqueue/send to every owner the
          // fallback missed; requeue (no dead-letter) while the
          // owner set still cannot be derived.
          // Legacy NULL/malformed event identity (R571P-2): assign
          // a durable UUID under the claim fence on first claim so
          // coverage and recovery rows bind to one stable event.
          let eventId = row.event_id
          if (!isCanonicalEventId(eventId)) {
            const assigned = (await sql.query(
              NOTIFICATION_OWNER_OBLIGATION_ASSIGN_EVENT_SQL,
              [row.id, claimToken,
               isCanonicalEventId(row.id) ? row.id : deps.randomUUID()])) as Array<{ event_id: string }>
            if (assigned.length !== 1 || !isCanonicalEventId(assigned[0].event_id)) {
              console.error(JSON.stringify({
                event: "workbench-notify-failed", kind: "owner-obligation",
                reason: "event-assign-fenced" }))
              return
            }
            eventId = assigned[0].event_id
          }
          const recovery = await recoverOwnerObligationFlow({
            listOwnerEmails: () => deps.listOwnerEmails(),
            coveredRecipients: async () => {
              const covered = (await sql.query(NOTIFICATION_OWNER_COVERED_SQL,
                [eventId])) as Array<{ recipient: unknown }>
              return covered.map((c) => c.recipient)
            },
            inFlightRecipients: async () => {
              const inFlight = (await sql.query(NOTIFICATION_OWNER_INFLIGHT_SQL,
                [eventId])) as Array<{ recipient: unknown }>
              return inFlight.map((c) => c.recipient)
            },
            sendToRecipient: (to, signal) =>
              sendViaOutbox("owner-change", to, row.subject, row.body, eventId, signal),
            onFailure: () => console.error(JSON.stringify(
              { event: "workbench-notify-failed", kind: "owner-obligation" })),
          })
          if (recovery.complete) {
            const done = (await sql.query(NOTIFICATION_OUTBOX_FINALIZE_SQL,
              [row.id, claimToken, "sent", null])) as unknown[]
            if (done.length > 0) sent += 1
          } else {
            await sql.query(NOTIFICATION_OWNER_OBLIGATION_REQUEUE_SQL,
              [row.id, claimToken, "owner-set-unavailable"])
          }
          return
        }
        if (!isNotificationOutboxKind(row.kind)) {
          const done = (await sql.query(NOTIFICATION_OUTBOX_FINALIZE_SQL,
            [row.id, claimToken, "dead", "unknown-kind"])) as unknown[]
          if (done.length > 0) dead += 1
          return
        }
        const { result, finalized } = await retryOutboxRowFlow({
          id: row.id,
          send: (idempotencyKey) => deps.sendEmail(row.kind as EmailKind, row.recipient,
            row.subject, row.body, { idempotencyKey }),
          finalize: async (status, reason) => (await sql.query(
            NOTIFICATION_OUTBOX_FINALIZE_SQL,
            [row.id, claimToken, status, reason])) as unknown[],
          onFinalizeFenced: () => console.error(JSON.stringify({
            event: "workbench-notify-failed", kind: row.kind,
            reason: "outbox-finalize-fenced" })),
        })
        const done = finalized as Array<{ status: string }>
        if (done.length === 0) {
          // fenced outcome already logged by the flow callback
        } else if (result.sent) sent += 1
        else if (done[0].status === "dead") dead += 1
      } catch {
        // Leave the lease to expire; the row stays claimable and the
        // attempt is not burned by this worker's failure.
        console.error(JSON.stringify({ event: "workbench-notify-failed", kind: "outbox-retry" }))
      }
    }))
    return { claimed: claimed.length, sent, dead }
  }

  return { sendViaOutbox, retryNotificationOutbox }
}
