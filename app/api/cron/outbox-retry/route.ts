import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
// Bounded batch (20) with per-send timeouts; provider plan limit
// must be verified before any schedule is approved (WB115).
export const maxDuration = 60
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0", "Referrer-Policy": "no-referrer" }
import { retryNotificationOutbox } from "@/lib/auth-server"
import {
  createOutboxRetryCronRateLimiter, handleOutboxRetryCron,
} from "@/lib/cron-outbox-retry"

// WB118: per-instance rate-limit/lockout state (see lib docs;
// not a durable/distributed limiter).
const cronRateLimiter = createOutboxRetryCronRateLimiter()

/**
 * WB114/WB115: authenticated outbox-retry cron endpoint, DISABLED
 * by default, unscheduled (no vercel.json crons entry). Runs one
 * bounded batch only with a high-entropy CRON_SECRET presented as
 * Bearer and WORKBENCH_OUTBOX_RETRY_CRON_ENABLED exactly "true".
 * Every denial is an identical 401 (no configuration oracle).
 * Counts-only response; never message content or secret material.
 */
export async function GET(request: Request) {
  const result = await handleOutboxRetryCron({
    authorization: request.headers.get("authorization"),
    secret: process.env.CRON_SECRET,
    enabled: process.env.WORKBENCH_OUTBOX_RETRY_CRON_ENABLED,
    retry: retryNotificationOutbox,
    limiter: cronRateLimiter,
    // WB116: dead-letter alerting disabled unless exactly "true";
    // default sink is one structured counts-only server log line.
    alertEnabled: process.env.WORKBENCH_DEAD_LETTER_ALERT_ENABLED,
    onDeadLetter: (alert) => console.error(JSON.stringify(alert)),
  })
  if (result.status === 500)
    console.error(JSON.stringify({
      event: "workbench-notify-failed", kind: "outbox-retry-cron",
    }))
  return NextResponse.json(result.body, {
    status: result.status, headers: noStoreHeaders,
  })
}
