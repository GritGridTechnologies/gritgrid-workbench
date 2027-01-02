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
 * loopback/private literal hosts refused (SSRF guard for a
 * server-side fetch; DNS-rebinding to private ranges remains a
 * residual -- only configure a trusted provider endpoint),
 * redirects refused, 5s timeout, optional bearer token header.
 * Non-2xx/network failure throws so the handler reports
 * alerted:false without masking the retry. Enabling this in any
 * environment is a provider change needing owner approval; no
 * endpoint, token or schedule is configured by this code.
 */
export const DEAD_LETTER_WEBHOOK_TIMEOUT_MS = 5_000

function isPrivateV4(a:number,b:number):boolean{
  return a===0||a===10||a===127||(a===172&&b>=16&&b<=31)||
    (a===192&&b===168)||(a===169&&b===254)||(a===100&&b>=64&&b<=127)
}
function parseV6(host:string):number[]|null{
  let h=host
  const v4=h.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
  if(v4){const n=v4.slice(2).map(Number); if(n.some(x=>x>255))return null;
    h=v4[1]+((n[0]<<8)|n[1]).toString(16)+":"+((n[2]<<8)|n[3]).toString(16)}
  const halves=h.split("::"); if(halves.length>2)return null
  const parse=(x:string)=>x===""?[]:x.split(":").map(g=>/^[0-9a-f]{1,4}$/.test(g)?parseInt(g,16):NaN)
  const left=parse(halves[0]), right=halves.length===2?parse(halves[1]):[]
  if([...left,...right].some(Number.isNaN))return null
  if(halves.length===1)return left.length===8?left:null
  if(left.length+right.length>7)return null
  return [...left,...Array(8-left.length-right.length).fill(0),...right]
}
function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "")
  if (host === "localhost" || host.endsWith(".localhost")) return true
  if (host.startsWith("[") && host.endsWith("]")) {
    const g=parseV6(host.slice(1,-1)); if(!g)return true
    if(g.every(x=>x===0))return true // ::
    if(g.slice(0,7).every(x=>x===0)&&g[7]===1)return true // ::1
    if((g[0]&0xffc0)===0xfe80)return true // fe80::/10
    if((g[0]&0xfe00)===0xfc00)return true // fc00::/7
    // IPv4-mapped ::ffff:a.b.c.d and compatible ::a.b.c.d
    if(g.slice(0,5).every(x=>x===0)&&(g[5]===0xffff||g[5]===0))
      return isPrivateV4(g[6]>>8,g[6]&0xff)
    return false
  }
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
  if (!v4) return false
  return isPrivateV4(Number(v4[1]),Number(v4[2]))
}

export function createDeadLetterWebhookSink(input: {
  enabled: string | undefined
  url: string | undefined
  token?: string | undefined
  fetchImpl?: typeof fetch
}): ((alert: DeadLetterAlert) => Promise<void>) | undefined {
  if (input.enabled !== "true" || !input.url) return undefined
  let parsed: URL
  try { parsed = new URL(input.url) } catch { return undefined }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password ||
      isPrivateOrLoopbackHost(parsed.hostname)) return undefined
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
