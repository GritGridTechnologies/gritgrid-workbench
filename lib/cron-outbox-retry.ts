import { createHash, timingSafeEqual } from "node:crypto"

/**
 * WB114: outbox retry cron gate (pure, unit-testable).
 *
 * Safe by default: the cron route is DISABLED unless
 * WORKBENCH_OUTBOX_RETRY_CRON_ENABLED is exactly "true" AND a
 * CRON_SECRET of at least 16 characters is configured server-side.
 * There is deliberately no vercel.json crons entry in this tree:
 * scheduling is a provider change needing owner approval, and the
 * retry remains manual/operator-run until then. Enabling the flag
 * alone schedules nothing; it only permits an authenticated manual
 * or provider-scheduled invocation to run one bounded batch.
 */
export const OUTBOX_RETRY_CRON_BATCH = 20
export const OUTBOX_RETRY_CRON_MIN_SECRET = 16

export type CronGateVerdict =
  | { ok: true }
  | { ok: false; status: 401 | 503; reason: string }

function digest(value: string) {
  return createHash("sha256").update(value, "utf8").digest()
}

export function evaluateOutboxRetryCron(input: {
  authorization: string | null
  secret: string | undefined
  enabled: string | undefined
}): CronGateVerdict {
  const secret = input.secret?.trim() ?? ""
  if (secret.length < OUTBOX_RETRY_CRON_MIN_SECRET)
    return { ok: false, status: 503, reason: "cron-not-configured" }
  const header = input.authorization ?? ""
  const presented = header.startsWith("Bearer ") ? header.slice(7) : ""
  if (!presented || !timingSafeEqual(digest(presented), digest(secret)))
    return { ok: false, status: 401, reason: "unauthorized" }
  if (input.enabled !== "true")
    return { ok: false, status: 503, reason: "cron-disabled" }
  return { ok: true }
}
