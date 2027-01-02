import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0", "Referrer-Policy": "no-referrer" }
import { retryNotificationOutbox } from "@/lib/auth-server"
import {
  OUTBOX_RETRY_CRON_BATCH, evaluateOutboxRetryCron,
} from "@/lib/cron-outbox-retry"

/**
 * WB114: authenticated outbox-retry cron endpoint, DISABLED by
 * default. No vercel.json crons entry ships in this tree, so
 * nothing schedules this route; scheduling is a provider change
 * needing owner approval. An invocation runs only when
 * CRON_SECRET (>=16 chars) is configured, the caller presents it
 * as a Bearer token (the provider cron convention), and
 * WORKBENCH_OUTBOX_RETRY_CRON_ENABLED is exactly "true".
 * Overlap safety is the outbox claim fencing inside
 * retryNotificationOutbox (SKIP LOCKED + claim token + lease);
 * the batch is bounded and the response carries counts only --
 * never message content or secret material.
 */
export async function GET(request: Request) {
  const verdict = evaluateOutboxRetryCron({
    authorization: request.headers.get("authorization"),
    secret: process.env.CRON_SECRET,
    enabled: process.env.WORKBENCH_OUTBOX_RETRY_CRON_ENABLED,
  })
  if (!verdict.ok)
    return NextResponse.json(
      { ok: false, reason: verdict.reason },
      { status: verdict.status, headers: noStoreHeaders },
    )
  try {
    const result = await retryNotificationOutbox(OUTBOX_RETRY_CRON_BATCH)
    return NextResponse.json(
      { ok: true, claimed: result.claimed, sent: result.sent, dead: result.dead },
      { headers: noStoreHeaders },
    )
  } catch {
    console.error(JSON.stringify({
      event: "workbench-notify-failed", kind: "outbox-retry-cron",
    }))
    return NextResponse.json(
      { ok: false, reason: "retry-failed" },
      { status: 500, headers: noStoreHeaders },
    )
  }
}
