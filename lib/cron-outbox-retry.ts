import { createHash, timingSafeEqual } from "node:crypto"

/**
 * WB114/WB115: outbox retry cron gate + handler (unit-testable).
 * DISABLED unless WORKBENCH_OUTBOX_RETRY_CRON_ENABLED is exactly
 * "true" AND a high-entropy CRON_SECRET (>=32 chars, >=8 distinct
 * characters; generate with a CSPRNG, e.g. openssl rand -base64 32)
 * is configured server-side. No vercel.json crons entry ships:
 * scheduling is a provider change needing owner approval.
 *
 * WB115 (Astra/GPT #114 residuals): every denial is the SAME
 * 401 unauthorized -- not-configured, wrong secret and
 * correct-secret-but-disabled are indistinguishable, so the route
 * is not a secret-validity/configuration oracle. The handler takes
 * injected env/retry so tests invoke real handler logic.
 */
export const OUTBOX_RETRY_CRON_BATCH = 20
export const OUTBOX_RETRY_CRON_MIN_SECRET = 32
export const OUTBOX_RETRY_CRON_MIN_DISTINCT = 8

export type CronGateVerdict =
  | { ok: true }
  | { ok: false; status: 401; reason: "unauthorized" }

const DENIED: CronGateVerdict = { ok: false, status: 401, reason: "unauthorized" }

function digest(value: string) {
  return createHash("sha256").update(value, "utf8").digest()
}

export function evaluateOutboxRetryCron(input: {
  authorization: string | null
  secret: string | undefined
  enabled: string | undefined
}): CronGateVerdict {
  const secret = input.secret?.trim() ?? ""
  const header = input.authorization ?? ""
  const presented = header.startsWith("Bearer ") ? header.slice(7) : ""
  const matches = timingSafeEqual(digest(presented), digest(secret))
  const configured =
    secret.length >= OUTBOX_RETRY_CRON_MIN_SECRET &&
    new Set(secret).size >= OUTBOX_RETRY_CRON_MIN_DISTINCT
  if (!configured || !presented || !matches || input.enabled !== "true")
    return DENIED
  return { ok: true }
}

export type OutboxRetryCounts = { claimed: number; sent: number; dead: number }

export async function handleOutboxRetryCron(input: {
  authorization: string | null
  secret: string | undefined
  enabled: string | undefined
  retry: (batch: number) => Promise<OutboxRetryCounts>
}): Promise<{
  status: number
  body:
    | { ok: true; claimed: number; sent: number; dead: number }
    | { ok: false; reason: string }
}> {
  const verdict = evaluateOutboxRetryCron(input)
  if (!verdict.ok)
    return { status: verdict.status, body: { ok: false, reason: verdict.reason } }
  try {
    const result = await input.retry(OUTBOX_RETRY_CRON_BATCH)
    return {
      status: 200,
      body: { ok: true, claimed: result.claimed, sent: result.sent, dead: result.dead },
    }
  } catch {
    return { status: 500, body: { ok: false, reason: "retry-failed" } }
  }
}
