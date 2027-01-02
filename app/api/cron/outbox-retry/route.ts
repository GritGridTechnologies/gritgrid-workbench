import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
// Bounded batch (20) with per-send timeouts; provider plan limit
// must be verified before any schedule is approved (WB115).
export const maxDuration = 60
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0", "Referrer-Policy": "no-referrer" }
import { retryNotificationOutbox } from "@/lib/auth-server"
import {
  createDeadLetterWebhookSink, createOutboxRetryCronRateLimiter,
  handleOutboxRetryCron,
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
    // WB119: external webhook channel, disabled unless its own
    // flag is exactly "true" and a safe https URL is configured
    // (owner-approved provider change; nothing configured here).
    // Log sink always runs first; webhook failure -> alerted:false.
    onDeadLetter: async (alert) => {
      console.error(JSON.stringify(alert))
      const webhook = createDeadLetterWebhookSink({
        enabled: process.env.WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_ENABLED,
        url: process.env.WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_URL,
        allowedHosts:
          process.env.WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_ALLOWED_HOSTS,
        token: process.env.WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_TOKEN,
      })
      if (process.env.WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_ENABLED === "true" &&
          !webhook)
        throw new Error("dead-letter webhook enabled but URL unsafe/unconfigured/not allowlisted")
      if (webhook) await webhook(alert)
    },
  })
  if (result.status === 500)
    console.error(JSON.stringify({
      event: "workbench-notify-failed", kind: "outbox-retry-cron",
    }))
  return NextResponse.json(result.body, {
    status: result.status, headers: noStoreHeaders,
  })
}
