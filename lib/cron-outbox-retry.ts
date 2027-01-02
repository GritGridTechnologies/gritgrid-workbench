import { createHash, timingSafeEqual } from "node:crypto"
import { isPrivateBackendHostname } from "./workbench-helpers.ts"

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


/**
 * WB118: route rate-limit/lockout (GPT/Astra #114/#115 residual).
 * In-memory per server instance -- defence in depth only, NOT a
 * durable/distributed limiter: serverless instances each hold
 * their own state, so this bounds guessing/hammering per instance
 * and must not be claimed as a global guarantee. The route stays
 * disabled/unscheduled; enabling/scheduling remains owner-gated.
 *
 * - 10 gate failures inside 5 minutes lock the route for
 *   5 minutes. During lockout EVERY request, correct secret or
 *   not, gets the identical 401 (no secret-validity oracle), and
 *   attempts during lockout do not extend it.
 * - A successful gate pass clears the failure count.
 * - Authorized runs are limited to one per 30 seconds (429 only
 *   after the gate passes, so unauthenticated callers learn
 *   nothing new); a failed retry still consumes the slot so a
 *   broken database cannot be hammered.
 * Trade-off, accepted for a disabled/manual route: an attacker
 * who can reach the route can keep it locked by failing 10x per
 * lockout period, delaying retries (rows stay queued/dead for
 * the runbook). Availability of this route is worth less than
 * bounding secret guessing.
 */
export const OUTBOX_RETRY_CRON_MAX_FAILURES = 10
export const OUTBOX_RETRY_CRON_FAILURE_WINDOW_MS = 5 * 60_000
export const OUTBOX_RETRY_CRON_LOCKOUT_MS = 5 * 60_000
export const OUTBOX_RETRY_CRON_MIN_RUN_INTERVAL_MS = 30_000

export type OutboxRetryCronRateLimiter = {
  isLocked: (nowMs: number) => boolean
  recordFailure: (nowMs: number) => void
  recordGatePass: () => void
  tryAcquireRun: (nowMs: number) => boolean
}

export function createOutboxRetryCronRateLimiter(): OutboxRetryCronRateLimiter {
  let failures: number[] = []
  let lockedUntilMs = 0
  let lastRunMs = Number.NEGATIVE_INFINITY
  return {
    isLocked: (nowMs) => nowMs < lockedUntilMs,
    recordFailure: (nowMs) => {
      if (nowMs < lockedUntilMs) return
      failures = failures.filter(
        (t) => nowMs - t < OUTBOX_RETRY_CRON_FAILURE_WINDOW_MS)
      failures.push(nowMs)
      if (failures.length >= OUTBOX_RETRY_CRON_MAX_FAILURES) {
        lockedUntilMs = nowMs + OUTBOX_RETRY_CRON_LOCKOUT_MS
        failures = []
      }
    },
    recordGatePass: () => { failures = [] },
    tryAcquireRun: (nowMs) => {
      if (nowMs - lastRunMs < OUTBOX_RETRY_CRON_MIN_RUN_INTERVAL_MS)
        return false
      lastRunMs = nowMs
      return true
    },
  }
}

export type OutboxRetryCounts = { claimed: number; sent: number; dead: number }

/**
 * WB116: dead-letter alert payload -- counts only, never message
 * content, addresses or secrets. Alerting is DISABLED unless
 * WORKBENCH_DEAD_LETTER_ALERT_ENABLED is exactly "true" (route
 * wiring); the default sink is a structured server log line.
 * WB119 adds an opt-in external webhook channel (below), still
 * DISABLED by default; enabling it is a provider change needing
 * owner approval.
 * See docs/outbox-dead-letter-runbook.md.
 */
export type DeadLetterAlert = {
  event: "workbench-outbox-dead-letter-alert"
  claimed: number; sent: number; dead: number
}

/**
 * WB117: validate every alert count before it reaches the sink
 * (GPT/Astra #116 P3). All counts must be non-negative safe
 * integers, at least one row must have dead-lettered, claimed
 * cannot exceed the bounded batch, and sent + dead cannot exceed
 * claimed (the retry implementation's own invariants). Malformed
 * or inconsistent counts suppress the alert (alerted:false); the
 * retry response itself is unchanged.
 */
export function isValidDeadLetterCounts(
  counts: OutboxRetryCounts,
): boolean {
  const { claimed, sent, dead } = counts
  return (
    Number.isSafeInteger(claimed) && claimed >= 0 &&
    Number.isSafeInteger(sent) && sent >= 0 &&
    Number.isSafeInteger(dead) && dead > 0 &&
    claimed <= OUTBOX_RETRY_CRON_BATCH &&
    sent + dead <= claimed
  )
}

export async function handleOutboxRetryCron(input: {
  authorization: string | null
  secret: string | undefined
  enabled: string | undefined
  retry: (batch: number) => Promise<OutboxRetryCounts>
  alertEnabled?: string | undefined
  limiter?: OutboxRetryCronRateLimiter
  nowMs?: number
  onDeadLetter?: (alert: DeadLetterAlert) => void | Promise<void>
}): Promise<{
  status: number
  body:
    | { ok: true; claimed: number; sent: number; dead: number; alerted: boolean }
    | { ok: false; reason: string }
}> {
  const nowMs = input.nowMs ?? Date.now()
  const verdict = evaluateOutboxRetryCron(input)
  // WB118: lockout denial is identical for correct and incorrect
  // secrets; gate failures feed the limiter, a pass clears it.
  if (input.limiter?.isLocked(nowMs))
    return { status: 401, body: { ok: false, reason: "unauthorized" } }
  if (!verdict.ok) {
    input.limiter?.recordFailure(nowMs)
    return { status: verdict.status, body: { ok: false, reason: verdict.reason } }
  }
  input.limiter?.recordGatePass()
  if (input.limiter && !input.limiter.tryAcquireRun(nowMs))
    return { status: 429, body: { ok: false, reason: "rate-limited" } }
  try {
    const result = await input.retry(OUTBOX_RETRY_CRON_BATCH)
    let alerted = false
    if (input.alertEnabled === "true" && input.onDeadLetter &&
        isValidDeadLetterCounts(result)) {
      try {
        await input.onDeadLetter({
          event: "workbench-outbox-dead-letter-alert",
          claimed: result.claimed, sent: result.sent, dead: result.dead,
        })
        alerted = true
      } catch {
        // Alert failure never masks a successful retry; the dead
        // count is still in the response and the rows stay dead
        // for the runbook path.
        alerted = false
      }
    }
    return {
      status: 200,
      body: { ok: true, claimed: result.claimed, sent: result.sent,
        dead: result.dead, alerted },
    }
  } catch {
    return { status: 500, body: { ok: false, reason: "retry-failed" } }
  }
}

/**
 * WB119: external dead-letter alert channel -- opt-in HTTPS
 * webhook, DISABLED unless
 * WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_ENABLED is exactly "true"
 * (route wiring) AND a safe URL is configured. Payload is the
 * counts-only DeadLetterAlert, never message content, addresses
 * or secrets. Safety bounds: https only, no embedded credentials,
 * loopback/private/special-use literal hosts refused via the shared
 * isPrivateBackendHostname classifier (SSRF guard for a
 * server-side fetch; DNS-rebinding to private ranges remains a
 * residual -- only configure a trusted provider endpoint),
 * redirects refused, 5s timeout, optional bearer token header.
 * WB122: the URL hostname must exactly match an entry in
 * WORKBENCH_DEAD_LETTER_ALERT_WEBHOOK_ALLOWED_HOSTS (comma list,
 * no wildcards/subdomains/ports/paths); no allowlist = no sink.
 * This narrows DNS-rebinding exposure to the operator-approved
 * provider hostname only; connection-time resolved-address
 * enforcement remains owed before enabling. WB123: canonical
 * endpoint only -- default https port, no query/fragment,
 * no trailing-dot hostname. WB124: no bare ?/# either -- the
 * URL parser normalises a trailing bare delimiter to empty
 * search/hash, so the raw string is checked too. WB125: the
 * raw string must already be canonical -- no whitespace/control/
 * backslash spellings the parser normalises away, no dot or
 * empty path segments, and no percent-encoded (or double-
 * encoded) ? # / \\ . delimiters a downstream decode could
 * revive; ordinary percent-encoding stays allowed.
 * Non-2xx/network failure throws so the handler reports
 * alerted:false without masking the retry. Enabling this in any
 * environment is a provider change needing owner approval; no
 * endpoint, token or schedule is configured by this code.
 */
export const DEAD_LETTER_WEBHOOK_TIMEOUT_MS = 5_000

export function createDeadLetterWebhookSink(input: {
  enabled: string | undefined
  url: string | undefined
  allowedHosts?: string | undefined
  token?: string | undefined
  fetchImpl?: typeof fetch
}): ((alert: DeadLetterAlert) => Promise<void>) | undefined {
  if (input.enabled !== "true" || !input.url) return undefined
  // WB124: a bare trailing ? or # parses to empty search/hash,
  // invisible to the WB123 check below; refuse any ?/# in the
  // raw configured string so the endpoint is exactly canonical.
  if (input.url.includes("?") || input.url.includes("#")) return undefined
  // WB125: the raw string must already be the canonical endpoint.
  // The parser silently strips leading/trailing whitespace and
  // embedded tab/newline, treats backslash as a separator and
  // resolves dot segments; percent-encoded (or double-encoded)
  // ? # / \ . delimiters stay path data here but a downstream
  // decode would turn them into real delimiters. Refuse all of
  // those spellings; ordinary percent-encoding (e.g. %20) stays.
  if (/[\s\\\u0000-\u001f\u007f]/.test(input.url) ||
      /%(?:25)?(?:3f|23|2f|5c|2e)/i.test(input.url) ||
      /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(input.url))
    return undefined
  const rawPath = /^https:\/\/[^/]+(\/.*)?$/i.exec(input.url)?.[1] ?? ""
  if (rawPath.split("/").some((seg, i, all) =>
      seg === "." || seg === ".." ||
      (seg === "" && i > 0 && i < all.length - 1)))
    return undefined
  let parsed: URL
  try { parsed = new URL(input.url) } catch { return undefined }
  // WB123 canonical endpoint: default https port only (URL
  // normalises :443 to ""), no query/fragment (no token-in-URL
  // leakage into logs; use the bearer header), no trailing-dot
  // host alias bypassing the exact allowlist spelling.
  if (parsed.protocol !== "https:" || parsed.username || parsed.password ||
      parsed.port || parsed.search || parsed.hash ||
      parsed.hostname.endsWith(".") ||
      isPrivateBackendHostname(parsed.hostname)) return undefined
  // WB122 exact provider hostname allowlist (fail closed).
  const host = parsed.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1")
  const entries = (input.allowedHosts ?? "").split(",")
    .map((e) => e.trim().toLowerCase())
  if (!entries.length || entries.some((e) => !e ||
      /[\s*@/?#]/.test(e) || e.endsWith(".") ||
      (e.includes(":") && !e.replace(/^\[(.*)\]$/, "$1").includes("::") &&
        e.replace(/^\[(.*)\]$/, "$1").split(":").length < 3)))
    return undefined
  if (!entries.some((e) =>
      e.replace(/^\[(.*)\]$/, "$1") === host)) return undefined
  const fetchImpl = input.fetchImpl ?? fetch
  const token = input.token?.trim()
  return async (alert) => {
    const response = await fetchImpl(parsed.toString(), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(DEAD_LETTER_WEBHOOK_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(alert),
    })
    if (!response.ok)
      throw new Error(`dead-letter webhook HTTP ${response.status}`)
  }
}
