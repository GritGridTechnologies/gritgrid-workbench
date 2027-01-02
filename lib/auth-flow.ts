import { createHash, createHmac, randomInt, timingSafeEqual } from "node:crypto"

/** Pure, unit-testable helpers for sign-up approval + email OTP. No secrets here. */

/** Unverified = signed up, email OTP not yet verified (not eligible for
 *  approval). Pending = PENDING_APPROVAL after email verification. */
export type AccountStatus = "Active" | "Pending" | "Rejected" | "Disabled" | "Unverified"

export const SIGNUP_GENERIC_MESSAGE =
  "If this email can be registered, a verification code has been emailed. Enter it to verify your email; your account then stays pending owner approval and cannot access the dashboard until approved."
export const SIGNUP_VERIFIED_MESSAGE =
  "Email verified. Your account is now pending owner approval. You cannot access the dashboard until an owner approves it; you will be emailed once a decision is made, then sign in with the password you chose."

/** Persisted OTP purpose discriminator (migration 0003). */
export type OtpPurpose = "LOGIN" | "SIGNUP_VERIFY"
export function isOtpPurpose(v: unknown): v is OtpPurpose { return v === "LOGIN" || v === "SIGNUP_VERIFY" }
/** Account state required to consume an OTP of each purpose, re-checked
 *  at consumption so state changes after issuance cannot cross purposes. */
export function otpPurposeEligible(purpose: OtpPurpose, status: string): boolean {
  return purpose === "LOGIN" ? status === "Active" : status === "Unverified"
}

export const PASSWORD_MIN_LENGTH = 10
export const PASSWORD_MAX_BYTES = 72

export function canLogin(status: string): boolean {
  return status === "Active"
}

export function validateSignup(name: string, email: string, password: string): string | null {
  if (!name.trim() || name.trim().length > 120) return "Enter your name."
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || email.trim().length > 254)
    return "Enter a valid email address."
  // bcrypt truncates past 72 bytes; reject longer instead of silently weakening.
  if (password.length < PASSWORD_MIN_LENGTH || Buffer.byteLength(password, "utf8") > PASSWORD_MAX_BYTES)
    return "Password must be 10-72 characters."
  return null
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url")
}

/**
 * Bearer approval-link tokens are RETIRED (#77 successor): approval
 * authority is an authenticated Active OWNER session + step-up
 * password in the pending queue, identical for both owners, and
 * notification goes to every Active OWNER row -- never a singular
 * env mailbox. No token mint/verify helper remains in app code;
 * legacy approval-token rows are invalidated by DECISION_APPLY_SQL
 * and by owner promotion/demotion rotation.
 */

export const OTP_TTL_MS = 10 * 60 * 1000
export const OTP_MAX_ATTEMPTS = 5
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000
export const OTP_MAX_RESENDS = 3

export function generateOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0")
}

/**
 * OTPs are stored only as HMAC-SHA256 keyed by the server secret, so a
 * database leak alone cannot brute-force the 6-digit space offline.
 */
export function hashOtp(challengeId: string, code: string, secret: string): string {
  return createHmac("sha256", secret).update(`otp:${challengeId}:${code}`).digest("hex")
}

export function otpMatches(challengeId: string, code: string, storedHash: string, secret: string): boolean {
  if (!secret) return false
  const given = Buffer.from(hashOtp(challengeId, code, secret), "hex")
  const expected = Buffer.from(storedHash, "hex")
  return given.length === expected.length && timingSafeEqual(given, expected)
}

export type OtpState = {
  expiresAtMs: number
  attempts: number
  consumed: boolean
}

export function otpRejection(state: OtpState, nowMs: number = Date.now()): string | null {
  if (state.consumed) return "This code was already used. Sign in again."
  if (state.expiresAtMs <= nowMs) return "This code has expired. Sign in again."
  if (state.attempts >= OTP_MAX_ATTEMPTS) return "Too many attempts. Sign in again."
  return null
}

/** Basic in-memory fixed-window rate limiter (per server instance). */
const buckets = new Map<string, { count: number; resetAt: number }>()
export function rateLimited(key: string, limit: number, windowMs: number, nowMs: number = Date.now()): boolean {
  // R571V-1: hostile seam values fail closed, never open; bucket
  // map is bounded -- at capacity with no expired bucket to evict
  // a NEW key is limited rather than growing memory without bound.
  if (typeof key !== "string" || !key ||
      !Number.isInteger(limit) || limit < 1 ||
      !Number.isFinite(windowMs) || windowMs <= 0 ||
      !Number.isFinite(nowMs)) return true
  if (buckets.size >= 10_000 && !buckets.has(key)) {
    for (const [k, v] of buckets) if (v.resetAt <= nowMs) buckets.delete(k)
    if (buckets.size >= 10_000) return true
  }
  const bucket = buckets.get(key)
  if (!bucket || bucket.resetAt <= nowMs) {
    buckets.set(key, { count: 1, resetAt: nowMs + windowMs })
    return false
  }
  bucket.count += 1
  return bucket.count > limit
}

/**
 * Client IP for rate limiting. On Vercel, `x-vercel-forwarded-for` and
 * `x-real-ip` are set by the platform edge and overwrite client-supplied
 * values, so they are trusted; a raw client `x-forwarded-for` is NOT
 * trusted (spoofable off-platform). Unknown collapses to one bucket.
 */
export function clientIp(headers: { get(name: string): string | null }): string {
  const vercel = headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim()
  if (vercel) return vercel
  const real = headers.get("x-real-ip")?.trim()
  if (real) return real
  return "unknown"
}

/** Strip CR/LF/control chars so a signup name cannot inject email headers/body lines. */
export function sanitizeDisplayName(name: string): string {
  // R571V-2: also strip bidi controls / zero-width / BOM so a
  // signup name cannot visually spoof owner mail, and truncate by
  // code point so a surrogate pair is never split.
  const cleaned = String(name ?? "")
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]+/g, " ")
    .replace(/\s+/g, " ").trim()
  return [...cleaned].slice(0, 120).join("")
}

/** R571O-4: retry-worker limit seam -- NaN/fractional/hostile
 * values normalise to a bounded positive integer instead of
 * starving every obligation (Math.min(NaN) poisoned the claim). */
export function normalizeRetryLimit(limit: unknown): number {
  const n = typeof limit === "string" ? Number(limit) : limit
  if (typeof n !== "number" || !Number.isFinite(n)) return 20
  return Math.max(1, Math.min(50, Math.floor(n)))
}

/** CSRF defence-in-depth: if Origin is present it must match Host. */
export function originAllowed(headers: { get(name: string): string | null }): boolean {
  const origin = headers.get("origin")
  if (!origin) return true
  const host = headers.get("host")
  try {
    return Boolean(host) && new URL(origin).host === host
  } catch {
    return false
  }
}

export const PASSWORD_RESET_TTL_MS = 15 * 60 * 1000

/** Permanent-password policy: same minimum as signup (owner decision 2026-12-26). */
export function validateNewPassword(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH || Buffer.byteLength(password, "utf8") > PASSWORD_MAX_BYTES)
    return "New password must be 10-72 characters."
  return null
}

/** Step-up re-auth bound (#78 P2-3): bcrypt truncates past 72 bytes,
 * so a longer step-up input is refused outright instead of silently
 * comparing only its first 72 bytes. Byte length, not char length. */
export function stepUpPasswordAcceptable(password: unknown): password is string {
  return typeof password === "string" && password.length > 0 &&
    Buffer.byteLength(password, "utf8") <= PASSWORD_MAX_BYTES
}
/** Per-actor step-up attempt bound (both owners identically),
 * independent of source IP: distributed guessing is capped and a
 * shared NAT cannot lock out the other owner. */
export const STEP_UP_MAX_ATTEMPTS = 20
export const STEP_UP_WINDOW_SECONDS = 900
/** Separate infrastructure-fault budget (R546-4), identical for both
 * owners: the first this-many hash/compare faults per window release
 * their reservation (a transient outage does not burn the failure
 * cap); faults beyond the budget retain the reservation, so repeated
 * deterministic faults are bounded by the main cap, reach the
 * threshold notification, and cannot flood evaluated attempts/audit
 * without limit. Counted on its own rate-limit key, never conflated
 * with wrong-password attempts while budget remains. */
export const STEP_UP_FAULT_MAX_ATTEMPTS = 5

/** Owner-notification delivery outcome. `sent < recipients` (or zero
 * recipients) is a delivery failure that must be signalled, never
 * silently discarded (R546-1). */
export type NotifyDelivery = { recipients: number; sent: number; incomplete?: boolean; eventId?: string }
export function notifyDeliveryIncomplete(delivery: NotifyDelivery): boolean {
  return delivery.incomplete === true ||
    !Number.isInteger(delivery.recipients) || !Number.isInteger(delivery.sent) ||
    delivery.recipients <= 0 || delivery.sent < delivery.recipients
}

/** R571W-2: invalid persisted timestamps must never throw
 * (RangeError from toISOString) after a transition committed or
 * while listing governance/session state. */
export function safeIsoTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null
  const ms = value instanceof Date ? value.getTime()
    : typeof value === "string" || typeof value === "number"
      ? new Date(value).getTime() : Number.NaN
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/** WB101 audit cursor: never emit a raw invalid timestamp as a
 * cursor. Truncation with an unparseable boundary is reported
 * cursorInvalid with nextCursor null (safe typed omission), so
 * callers surface it instead of paging from garbage. */
export function ownerAuditNextCursor(
  page: ReadonlyArray<{ id: string; created_at: unknown }>, limit: number,
): { nextCursor: { createdAt: string; id: string } | null;
     cursorInvalid: boolean } {
  if (page.length <= limit) return { nextCursor: null, cursorInvalid: false }
  const last = page[limit - 1]
  const createdAt = last ? safeIsoTimestamp(last.created_at) : null
  if (!last || !createdAt || typeof last.id !== "string" || !last.id)
    return { nextCursor: null, cursorInvalid: true }
  return { nextCursor: { createdAt, id: last.id }, cursorInvalid: false }
}

/** WB101 reset mail/token-kill seam: a failed/throwing send must
 * not leave a live unmailed token. Kill is retried boundedly and
 * must verify exact true; terminal failure is distinctly
 * signalled and tokenKilled:false is reported honestly (the
 * token then only dies at its short expiry -- operator alert). */
export async function sendResetMailOrKillFlow(deps: {
  send: () => Promise<{ sent: boolean }>
  killToken: () => Promise<boolean>
  /** WB102: prove the minted token is already used/expired when
   * the exact kill returns false (already-dead is killed). */
  verifyTokenDead?: () => Promise<boolean>
  /** WB102: broader user-scoped kill when exact kill fails. */
  killTokenFallback?: () => Promise<boolean>
  onFailure?: (reason: string) => void
  sleep?: (ms: number) => Promise<void>
}): Promise<{ sent: boolean; tokenKilled: boolean }> {
  let sent = false
  try { sent = (await deps.send())?.sent === true } catch { sent = false }
  if (sent) return { sent: true, tokenKilled: false }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      try { await (deps.sleep ?? ((ms: number) =>
        new Promise<void>((r) => setTimeout(r, ms))))(attempt * 100) }
      catch { /* best-effort backoff */ }
    }
    try { if (await deps.killToken() === true)
      return { sent: false, tokenKilled: true } } catch { /* retry */ }
    try { if (await deps.verifyTokenDead?.() === true)
      return { sent: false, tokenKilled: true } } catch { /* retry */ }
  }
  // WB102: exact kill terminally failed and token not proven
  // dead -- broader kill (all unused resets for the user) is
  // retried boundedly, exact true required, before terminal.
  for (let attempt = 0; attempt < 3 && deps.killTokenFallback; attempt++) {
    if (attempt > 0) {
      try { await (deps.sleep ?? ((ms: number) =>
        new Promise<void>((r) => setTimeout(r, ms))))(attempt * 100) }
      catch { /* best-effort backoff */ }
    }
    try { if (await deps.killTokenFallback() === true)
      return { sent: false, tokenKilled: true } } catch { /* retry */ }
    try { if (await deps.verifyTokenDead?.() === true)
      return { sent: false, tokenKilled: true } } catch { /* retry */ }
  }
  try { deps.onFailure?.("reset-token-kill-failed-terminal") }
  catch { /* signal only */ }
  return { sent: false, tokenKilled: false }
}

/** R571O-3: bound a seam promise so a hung DB/mail seam cannot
 * stall notification past its fence; timeout rejects. GPT99 P2:
 * the deadline timer is always cleared on settlement so a fast
 * seam never leaves a live timer keeping the invocation alive. */
export async function withDeadline<T>(
  promise: Promise<T>, timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<T>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("seam deadline exceeded")), timeoutMs)
    })])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** GPT99 P2 (R571U-2/U-3): signup owner notification as a pure
 * seam flow. The signup has already committed, so this never
 * throws: a throwing OR non-array owner-query result is a query
 * failure -- the durable obligation is persisted and the flow
 * returns incomplete instead of escaping before the fallback.
 * Malformed/duplicate/>2 owner rows persist the obligation and
 * still notify every valid owner; zero owners persists and
 * returns. Per-owner send failures are isolated and incomplete. */
export async function notifyOwnerOfSignupFlow(deps: {
  queryOwners: () => Promise<unknown>
  /** WB103: callbacks receive the one stable obligation identity
   * generated for this notice, reused across every retry so a
   * commit-with-lost-response retry is idempotent (same row id). */
  persistObligation: (obligationId: string) => Promise<unknown>
  /** WB102 fallback obligation (e.g. legacy NULL-event row) when
   * the primary insert terminally fails; exact true required. */
  persistFallbackObligation?: (obligationId: string) => Promise<unknown>
  sendToOwner: (email: string) => Promise<{ sent: boolean }>
  onFailure?: (reason: string) => void
  sleep?: (ms: number) => Promise<void>
}): Promise<{ recipients: number; sent: number; incomplete?: boolean;
              obligationPersisted?: boolean;
              obligationFallbackUsed?: boolean }> {
  const onFailure = (reason: string) => {
    try { deps.onFailure?.(reason) } catch { /* signal only */ }
  }
  // WB101: persist is retried boundedly and must return exact
  // true (or undefined from legacy void seams is NOT proof --
  // production returns boolean). Terminal failure is distinctly
  // signalled and reported obligationPersisted:false; the flow
  // never claims a durable obligation that did not land. There
  // is no second durable store to fall back to when the DB
  // insert itself fails, so terminal signal + incomplete is the
  // honest terminal state (operator alerting on that event).
  let obligationPersisted: boolean | undefined
  let obligationFallbackUsed = false
  const obligationId = crypto.randomUUID()
  const persist = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        try { await (deps.sleep ?? ((ms: number) =>
          new Promise<void>((r) => setTimeout(r, ms))))(attempt * 100) }
        catch { /* best-effort backoff */ }
      }
      try {
        if (await deps.persistObligation(obligationId) === true) {
          obligationPersisted = true; return
        }
      } catch { /* bounded retry */ }
    }
    // WB102: primary terminally failed -- try the fallback
    // obligation shape boundedly before declaring terminal.
    for (let attempt = 0; attempt < 3 && deps.persistFallbackObligation; attempt++) {
      if (attempt > 0) {
        try { await (deps.sleep ?? ((ms: number) =>
          new Promise<void>((r) => setTimeout(r, ms))))(attempt * 100) }
        catch { /* best-effort backoff */ }
      }
      try {
        if (await deps.persistFallbackObligation(obligationId) === true) {
          obligationPersisted = true; obligationFallbackUsed = true; return
        }
      } catch { /* bounded retry */ }
    }
    obligationPersisted = false
    onFailure("obligation-persist-failed-terminal")
  }
  let owners: unknown
  try {
    owners = await deps.queryOwners()
    if (!Array.isArray(owners))
      throw new Error("owner query returned non-array")
  } catch {
    onFailure("owner-query-failed")
    await persist()
    return { recipients: 0, sent: 0, incomplete: true, obligationPersisted,
      ...(obligationFallbackUsed ? { obligationFallbackUsed: true } : {}) }
  }
  const emails = owners.map((o) =>
    o && typeof o === "object" ? (o as { email?: unknown }).email : undefined)
  const classified = classifyRecipients(emails)
  let incomplete = false
  if (owners.length > 2 || classified.malformed > 0 ||
      classified.duplicates > 0) {
    incomplete = true
    onFailure("owner-cardinality-breach")
    await persist()
  }
  if (owners.length === 0) {
    onFailure("no-active-owner")
    await persist()
    return { recipients: 0, sent: 0, incomplete: true, obligationPersisted,
      ...(obligationFallbackUsed ? { obligationFallbackUsed: true } : {}) }
  }
  const results = await Promise.all(classified.recipients.map(async (email) => {
    try {
      const result = await deps.sendToOwner(email)
      if (result?.sent !== true) onFailure("approval-email-failed")
      return result?.sent === true
    } catch {
      onFailure("approval-email-failed")
      return false
    }
  }))
  const sent = results.filter(Boolean).length
  if (sent < classified.recipients.length) incomplete = true
  return { recipients: classified.recipients.length, sent,
    ...(incomplete ? { incomplete: true } : {}),
    ...(obligationPersisted !== undefined ? { obligationPersisted } : {}),
    ...(obligationFallbackUsed ? { obligationFallbackUsed: true } : {}) }
}
/** WB102: deadline with cooperative cancellation -- the seam
 * receives an AbortSignal aborted at the deadline, so seams
 * that support cancellation stop instead of running orphaned. */
export async function withDeadlineSignal<T>(
  run: (signal: AbortSignal) => Promise<T>, timeoutMs: number,
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([run(controller.signal),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error("seam deadline exceeded"))
        }, timeoutMs)
      })])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function normalizeDeadlineMs(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(60_000, Math.max(1, Math.floor(value))) : 10_000
}

/**
 * Notify every Active OWNER plus an optional target (R546-1 seam):
 * production wires the owner query + durable-outbox send; tests wire
 * failing doubles of exactly that shape. An owner-query failure
 * enqueues nothing and returns {recipients:0,sent:0}; a per-recipient
 * outbox failure is isolated and counted unsent. This function never
 * throws for those failures -- callers MUST check the returned counts
 * (notifyDeliveryIncomplete) and signal incomplete delivery; a
 * committed transition is never misreported as failed because mail
 * failed, and unsent mail stays in the outbox for retry.
 */
/** Canonical event identity (R571P-3): exactly the lowercase v4
 * UUID shape crypto.randomUUID() generates. Anything else (empty,
 * malformed, legacy free-text) is not an event identity and must
 * never bind coverage -- a reused/empty value would conflate
 * distinct notices and falsely cover a missing recipient. The
 * database CHECK in migration 0008 enforces the same shape. */
export function isCanonicalEventId(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      .test(value)
}

export async function notifyOwnersAndTargetFlow(
  deps: {
    listOwnerEmails: () => Promise<readonly unknown[]>
    sendToRecipient: (to: string, eventId: string) => Promise<{ sent: boolean }>
    onFailure?: () => void
    /** Known addresses (acting owner) used only if the owner query
     * fails after bounded retries, so durable outbox rows still
     * exist for retry instead of the notice vanishing (R551C-3). */
    fallbackEmails?: string[]
    /** Persist a durable incomplete-recipient obligation (R551F-1):
     * the retry worker re-derives the current owner set from it and
     * enqueues any owner the fallback missed. Returns false/throws
     * when the obligation itself could not be persisted. */
    persistIncompleteObligation?: (eventId: string) => Promise<boolean>
    /** WB102 fallback obligation shape when primary terminally fails. */
    persistFallbackObligation?: (eventId: string) => Promise<boolean>
    /** Release the obligation fence once the initial sends have
     * settled (R571P-4): until this runs the obligation is not
     * claimable, so a retry worker cannot race a slow initial
     * send, duplicate it, or finalise mid-notify. Returns false/
     * throws when the release could not be persisted (the bounded
     * fallback lease then governs recovery). */
    completeIncompleteObligation?: (eventId: string) => Promise<boolean>
    /** Injectable bounded backoff between owner-query retries. */
    sleep?: (ms: number) => Promise<void>
    /** WB101 terminal signal when obligation persist fails all retries. */
    onObligationPersistFailure?: () => void
    /** R571O-3 seam deadline (default 10s, clamped 1ms..60s). */
    timeoutMs?: number
  },
  targetEmail: string | null,
): Promise<NotifyDelivery> {
  // Event identity is generated inside the flow (R571P-3), never
  // caller-supplied: distinct identical notices always get
  // distinct identities, so coverage can never be conflated.
  const eventId = crypto.randomUUID()
  const deadlineMs = normalizeDeadlineMs(deps.timeoutMs)
  // R551L-2: a throwing failure-signal seam must never escape
  // or suppress fallback/obligation handling.
  const onFailure = () => { try { deps.onFailure?.() } catch { /* signal only */ } }
  let recipients: string[] | null = null
  let incomplete = false
  // Malformed non-null target (R551J-3): dropped but flagged
  // incomplete, never silently read as complete. A target that
  // duplicates an owner is dedupe, not malformed.
  const target = targetEmail === null || targetEmail === undefined
    ? { recipients: [] as string[], malformed: 0, duplicates: 0 }
    : classifyRecipients([targetEmail])
  if (target.malformed > 0) { incomplete = true; onFailure() }
  let queryFailed = false
  const rawSleep = deps.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  // R560M-3: a throwing/hostile sleep seam must never escape
  // before the fallback path -- backoff is best-effort only.
  const sleep = async (ms: number) => { try { await rawSleep(ms) } catch { /* best-effort */ } }
  for (let attempt = 0; attempt < 3 && recipients === null; attempt++) {
    if (attempt > 0) await sleep(attempt * 100)
    try {
      const owners = await withDeadline(deps.listOwnerEmails(), deadlineMs)
      if (!Array.isArray(owners)) throw new Error("owner query returned non-array")
      const classified = classifyRecipients(owners)
      if (classified.recipients.length === 0)
        throw new Error("no valid owner recipients")
      // R551L-1: incomplete flags commit only from the attempt
      // that actually succeeds -- a healed retry must not leave a
      // stale incomplete/obligation from an earlier bad snapshot.
      // R560M-1: more valid owners than the cap-2 invariant is
      // itself incomplete (cardinality breach), never silently
      // treated as a normal pair; all are still notified.
      if (classified.malformed > 0 || classified.duplicates > 0 ||
          classified.recipients.length > 2) incomplete = true
      recipients = dedupeRecipients(
        [...classified.recipients, ...target.recipients])
      queryFailed = false
    } catch { queryFailed = true }
  }
  if (queryFailed && recipients === null) onFailure()
  if (recipients === null) {
    incomplete = true
    recipients = dedupeRecipients(
      [...(deps.fallbackEmails ?? []), ...target.recipients])
  }
  // R551L-3: obligation persistence itself is retried boundedly;
  // one transient failure must not lose missing-owner recovery.
  const persistObligation = async (): Promise<boolean> => {
    if (!deps.persistIncompleteObligation) return false
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(attempt * 100)
      try {
        if (await withDeadline(deps.persistIncompleteObligation(eventId), deadlineMs) === true) return true
      } catch { /* bounded retry below */ }
    }
    for (let attempt = 0; attempt < 3 && deps.persistFallbackObligation; attempt++) {
      if (attempt > 0) await sleep(attempt * 100)
      try {
        if (await withDeadline(deps.persistFallbackObligation(eventId), deadlineMs) === true) return true
      } catch { /* bounded retry below */ }
    }
    onFailure()
    try { deps.onObligationPersistFailure?.() } catch { /* signal only */ }
    return false
  }
  let obligationPersisted = false
  if (incomplete) obligationPersisted = await persistObligation()
  const results = await Promise.all(recipients.map(async (to) => {
    try {
      const result = await withDeadline(deps.sendToRecipient(to, eventId), deadlineMs)
      return result.sent === true
    } catch {
      onFailure()
      return false
    }
  }))
  // R571O-1: a send that throws/fails AFTER a successful owner
  // query (e.g. pre-outbox-insert) previously left no durable
  // obligation, so that owner was unrecoverable. Persist the
  // obligation now (same event identity; recovery re-derives the
  // owner set and covered/in-flight rows prevent duplicates).
  if (results.some((ok) => !ok)) {
    incomplete = true
    if (!obligationPersisted) obligationPersisted = await persistObligation()
  }
  if (obligationPersisted && deps.completeIncompleteObligation) {
    // R571O-2/O-3: release is retried boundedly under deadline
    // and must return exact true; failure flags incomplete so
    // the fallback lease/recovery path is visibly owed.
    let released = false
    for (let attempt = 0; attempt < 3 && !released; attempt++) {
      if (attempt > 0) await sleep(attempt * 100)
      try {
        released = await withDeadline(
          deps.completeIncompleteObligation(eventId), deadlineMs) === true
      } catch { /* bounded retry */ }
    }
    if (!released) { incomplete = true; onFailure() }
  }
  return { recipients: recipients.length,
    sent: results.filter(Boolean).length, eventId,
    ...(incomplete ? { incomplete: true } : {}) }
}

/** Recipient marker for a durable incomplete-owner obligation row
 * in the notification outbox (R551F-1). Never emailed: the retry
 * worker recognises it, re-derives the current Active OWNER set,
 * and enqueues/sends the same subject/body to every owner who does
 * not already have a durable row for it. */
export const OWNER_OBLIGATION_RECIPIENT = "__owners-incomplete__"
/** Params: id,subject,body,eventId. Fenced until the initial
 * flow explicitly completes (R571P-4): the 15-minute
 * next_attempt_at is only a crash fallback, far beyond the
 * bounded initial send (10s hard email timeout, recipients in
 * parallel), and NOTIFICATION_OWNER_OBLIGATION_RELEASE_SQL makes
 * the obligation due as soon as the initial sends settle. A
 * retry worker therefore cannot claim/recover/finalise the
 * obligation while initial delivery is still in flight. */
export const NOTIFICATION_OWNER_OBLIGATION_INSERT_SQL = `
INSERT INTO workbench_notification_outbox
  (id, kind, recipient, subject, body, event_id, next_attempt_at)
VALUES ($1, 'owner-change', '${OWNER_OBLIGATION_RECIPIENT}', $2, $3, $4,
        NOW() + interval '15 minutes')
ON CONFLICT (id) DO UPDATE SET updated_at = NOW()
  WHERE workbench_notification_outbox.recipient = '${OWNER_OBLIGATION_RECIPIENT}'
    AND (workbench_notification_outbox.event_id IS NULL
         OR workbench_notification_outbox.event_id = $4)
RETURNING id`
/** WB102 fallback obligation: legacy NULL-event shape, used only
 * when the primary event-bound insert terminally fails (e.g.
 * event CHECK/constraint fault). WB103: callers pass the stable
 * event identity as the row id, so release matches by id and
 * recovery assigns that same identity as event_id -- initial
 * coverage stays bound, no duplicate resend. Retries are
 * idempotent on the primary key (lost-response safe).
 * Params: id(=eventId),subject,body. */
export const NOTIFICATION_OWNER_OBLIGATION_FALLBACK_INSERT_SQL = `
INSERT INTO workbench_notification_outbox
  (id, kind, recipient, subject, body, event_id, next_attempt_at)
VALUES ($1, 'owner-change', '${OWNER_OBLIGATION_RECIPIENT}', $2, $3, NULL,
        NOW() + interval '15 minutes')
ON CONFLICT (id) DO UPDATE SET updated_at = NOW()
  WHERE workbench_notification_outbox.recipient = '${OWNER_OBLIGATION_RECIPIENT}'
    AND (workbench_notification_outbox.event_id IS NULL
         OR workbench_notification_outbox.event_id = $1)
RETURNING id`
/** Release the initial-flow fence (R571P-4): make the obligation
 * due for recovery once initial sends have settled. Fenced to
 * the still-unclaimed obligation row for this exact event, so a
 * late/duplicate release cannot resurrect a claimed/finalised
 * row. Params: eventId. */
export const NOTIFICATION_OWNER_OBLIGATION_RELEASE_SQL = `
UPDATE workbench_notification_outbox
SET next_attempt_at = NOW(), updated_at = NOW()
WHERE recipient = '${OWNER_OBLIGATION_RECIPIENT}'
  AND (event_id = $1 OR id = $1)
  AND status IN ('pending', 'failed') AND claim_token IS NULL
RETURNING id`
/** Assign a durable event identity to a legacy obligation on
 * first claim (R571P-2): NULL (or pre-0008 malformed) event_id
 * is replaced under the claim-token fence, so coverage joins
 * and recovery recipient rows all bind to one stable UUID
 * instead of NULL matching nothing and re-sending forever.
 * A canonical event_id is never overwritten. Params:
 * id,claimToken,eventId. */
export const NOTIFICATION_OWNER_OBLIGATION_ASSIGN_EVENT_SQL = `
UPDATE workbench_notification_outbox
SET event_id = $3, updated_at = NOW()
WHERE id = $1 AND claim_token = $2
  AND recipient = '${OWNER_OBLIGATION_RECIPIENT}'
  AND (event_id IS NULL OR event_id !~
    '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
RETURNING event_id`
/** Requeue an obligation whose owner set still cannot be derived:
 * fenced by claim token, attempts reset so it cannot dead-letter
 * during a long outage (cooling-off is 24h), bounded 15-minute
 * backoff. Params: id,claimToken,reason. */
export const NOTIFICATION_OWNER_OBLIGATION_REQUEUE_SQL = `
UPDATE workbench_notification_outbox
SET status = 'failed', attempts = 0, last_reason = $3,
    next_attempt_at = NOW() + interval '15 minutes',
    claim_token = NULL, claimed_at = NULL, updated_at = NOW()
WHERE id = $1 AND claim_token = $2 AND recipient = '${OWNER_OBLIGATION_RECIPIENT}'
RETURNING id, status`
/** Owners already DELIVERED for this exact EVENT (param:
 * eventId; R551J-2/R571P-1): only status='sent' counts as
 * coverage. A pending/failed row may still dead-letter, so
 * counting it covered could finalise the obligation and
 * permanently miss that owner; dead rows likewise cover
 * nobody (R551K-1) and are re-sent. A repeat identical notice
 * is a different event and covers nobody; legacy NULL-event
 * rows cover nobody (at-least-once re-send, R571P-2). */
export const NOTIFICATION_OWNER_COVERED_SQL = `
SELECT DISTINCT LOWER(recipient) AS recipient
FROM workbench_notification_outbox
WHERE kind = 'owner-change' AND event_id = $1
  AND recipient <> '${OWNER_OBLIGATION_RECIPIENT}'
  AND status = 'sent'`
/** Owners with a still-retryable row for this exact EVENT
 * (param: eventId; R571P-1): recovery must not duplicate-send
 * while that row can still deliver, but the obligation stays
 * incomplete (requeued) until the row is sent -- or
 * dead-letters, after which recovery re-sends. (Attempt cap 5
 * mirrors NOTIFICATION_OUTBOX_MAX_ATTEMPTS below.) */
export const NOTIFICATION_OWNER_INFLIGHT_SQL = `
SELECT DISTINCT LOWER(recipient) AS recipient
FROM workbench_notification_outbox
WHERE kind = 'owner-change' AND event_id = $1
  AND recipient <> '${OWNER_OBLIGATION_RECIPIENT}'
  AND status IN ('pending', 'failed')
  AND attempts < 5`

/**
 * Recover one incomplete-owner obligation (R551F-1 seam): re-derive
 * the current owner set (per-element sanitised), send the notice to
 * every owner not already covered by a durable row, and report
 * whether the obligation is complete. Query failure / zero valid
 * owners / any malformed owner row (R551J-1) / any send that
 * throws or reports unsent (R551K-2) = not complete (caller
 * requeues with backoff); on requeue, owners whose durable row
 * now exists read as covered and are not duplicated, while an
 * owner whose row never landed is re-sent.
 */
export async function recoverOwnerObligationFlow(
  deps: {
    listOwnerEmails: () => Promise<readonly unknown[]>
    coveredRecipients: () => Promise<readonly unknown[]>
    /** Owners whose event row is still retryable (R571P-1):
     * skipped this pass (no duplicate) but the obligation
     * remains incomplete until that row sends or dead-letters. */
    inFlightRecipients?: () => Promise<readonly unknown[]>
    sendToRecipient: (to: string, signal?: AbortSignal) => Promise<{ sent: boolean }>
    onFailure?: () => void
    /** WB101 seam deadline (default 10s, clamped). A timed-out
     * seam is not cancelled (Promise.race cannot cancel DB/mail);
     * late completion reconciles via covered/in-flight rows and
     * the obligation stays incomplete/requeued meanwhile. */
    timeoutMs?: number
  },
): Promise<{ complete: boolean; recovered: number }> {
  const onFailure = () => { try { deps.onFailure?.() } catch { /* signal only */ } }
  let owners: string[]
  let malformedOwners = 0
  let duplicateOwners = 0
  try {
    const rawOwners = await withDeadline(deps.listOwnerEmails(), normalizeDeadlineMs(deps.timeoutMs))
    if (!Array.isArray(rawOwners)) throw new Error("owner query returned non-array")
    const classified = classifyRecipients(rawOwners)
    owners = classified.recipients
    malformedOwners = classified.malformed
    // R581-1130-3: shared-mailbox duplicate owner identities can
    // never be proven covered by one address send.
    duplicateOwners = classified.duplicates
  } catch { onFailure(); return { complete: false, recovered: 0 } }
  if (owners.length === 0) {
    onFailure(); return { complete: false, recovered: 0 }
  }
  if (malformedOwners > 0 || duplicateOwners > 0) onFailure()
  // R576F-3: read in-flight BEFORE covered. A row transitioning
  // pending->sent between the two snapshots then appears in at
  // least one set (in-flight first, covered second), so recovery
  // never duplicate-sends it; worst case completion is delayed
  // one requeue cycle. The reverse order left it in neither set.
  let inFlight = new Set<string>()
  if (deps.inFlightRecipients) {
    try {
      inFlight = new Set(dedupeRecipients(await withDeadline(deps.inFlightRecipients(), normalizeDeadlineMs(deps.timeoutMs)))
        .map((e) => e.toLowerCase()))
    } catch { onFailure(); return { complete: false, recovered: 0 } }
  }
  let covered: Set<string>
  try {
    covered = new Set(dedupeRecipients(await withDeadline(deps.coveredRecipients(), normalizeDeadlineMs(deps.timeoutMs)))
      .map((e) => e.toLowerCase()))
  } catch { onFailure(); return { complete: false, recovered: 0 } }
  const uncovered = owners.filter((e) => !covered.has(e.toLowerCase()))
  const awaitingInFlight = uncovered.filter(
    (e) => inFlight.has(e.toLowerCase()))
  const missing = uncovered.filter((e) => !inFlight.has(e.toLowerCase()))
  const results = await Promise.all(missing.map(async (to) => {
    try { return (await withDeadlineSignal(
      (signal) => deps.sendToRecipient(to, signal),
      normalizeDeadlineMs(deps.timeoutMs))).sent === true }
    catch { onFailure(); return false }
  }))
  // WB102 reconcile: a timed-out/aborted send may still have
  // landed its durable row late; re-read covered once and count
  // any missing owner now covered as recovered, instead of
  // requeueing/duplicating on a stale snapshot.
  if (results.some((ok) => !ok)) {
    try {
      const nowCovered = new Set(dedupeRecipients(await withDeadline(
        deps.coveredRecipients(), normalizeDeadlineMs(deps.timeoutMs)))
        .map((e) => e.toLowerCase()))
      missing.forEach((to, i) => {
        if (!results[i] && nowCovered.has(to.toLowerCase())) results[i] = true
      })
    } catch { onFailure() }
  }
  const sent = results.filter(Boolean).length
  if (sent < missing.length) onFailure()
  return { complete: owners.length <= 2 && malformedOwners === 0 && duplicateOwners === 0 &&
      awaitingInFlight.length === 0 && sent === missing.length,
    recovered: sent }
}

/** Validate a rate-limit reserve RETURNING row (R546-3): an empty or
 * malformed result is a hard error, never count 0 -- count 0 is
 * indistinguishable from a legitimate first reservation and would
 * fail open. Window identity must be present so a later release can
 * fence to exactly this window. */
export function parseRateLimitReserveRow(
  row: { count?: unknown; window_start?: unknown } | null | undefined,
): { count: number; windowStart: string } {
  const count = typeof row?.count === "string" ? Number(row.count) : row?.count
  const windowStart = row?.window_start instanceof Date
    ? row.window_start.toISOString()
    : typeof row?.window_start === "string" && row.window_start ? row.window_start : null
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || !windowStart)
    throw new Error("rate-limit reserve returned no valid row")
  return { count, windowStart }
}

/** State-row parser (R551C-2): count 0 is legitimate state after
 * releases, unlike a reserve RETURNING row. */
export function parseRateLimitStateRow(
  row: { count?: unknown; window_start?: unknown } | null | undefined,
): { count: number; windowStart: string } {
  const count = typeof row?.count === "string" ? Number(row.count) : row?.count
  const windowStart = row?.window_start instanceof Date
    ? row.window_start.toISOString()
    : typeof row?.window_start === "string" && row.window_start ? row.window_start : null
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || !windowStart)
    throw new Error("rate-limit state returned no valid row")
  return { count, windowStart }
}

/** Verify a release actually freed the slot (R551C-1): exactly one
 * RETURNING row in the fenced window proves it. Zero rows is only
 * acceptable when stored state proves the slot is already gone
 * (window rolled over/expired, or count already 0); zero rows with
 * the same live window still holding count means NOT released.
 * Malformed/mismatched rows throw (fail closed, held). */
export function verifyRateLimitRelease(
  rows: Array<{ count?: unknown; window_start?: unknown }>,
  windowStart: string,
  state: { count: number; windowStart: string } | null,
): boolean {
  if (rows.length === 1) {
    const row = parseRateLimitStateRow(rows[0])
    if (row.windowStart !== windowStart)
      throw new Error("rate-limit release returned mismatched window")
    return true
  }
  if (rows.length !== 0)
    throw new Error("rate-limit release returned multiple rows")
  return state === null || state.windowStart !== windowStart || state.count === 0
}

/** Boundary disposition for a reserved step-up attempt (#83 P2).
 * Reservation counts 1..MAX are EVALUATED against the password, so
 * a mismatch there is 'step-up-failed' — including the MAXth, which
 * was still evaluated; it merely reaches the cap, so it (and only
 * it, once per fixed window) triggers the owner notification.
 * Counts above MAX are BLOCKED before evaluation and audit as
 * 'step-up-rate-limited' with no repeat notification. A new fixed
 * window restarts the count at 1, so the threshold notification
 * fires once per window. Identical for both owners. */
export function stepUpAttemptDisposition(reservationCount: number): {
  blocked: boolean
  auditAction: "step-up-failed" | "step-up-rate-limited"
  notifyThreshold: boolean
} {
  if (reservationCount > STEP_UP_MAX_ATTEMPTS)
    return { blocked: true, auditAction: "step-up-rate-limited", notifyThreshold: false }
  return {
    blocked: false,
    auditAction: "step-up-failed",
    notifyThreshold: reservationCount === STEP_UP_MAX_ATTEMPTS,
  }
}

/** Strict identifier shape for user/request ids (R491-1): generated
 * ids are `USR-<uuid>` / `<uuid>`; anything with whitespace, CR/LF,
 * ANSI/control characters or separators is refused before it can
 * reach step-up context, governance mail or audit linkage. */
export function validId(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(v)
}

/** Bound + strip control/ANSI sequences from an audit detail string
 * (step-up action context) before it is stored or emailed. */
export function sanitizeAuditDetail(detail: string): string {
  return detail.replace(/\u001b\[[0-9;]*[A-Za-z]/g, " ")
    .replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200)
}

/** Durable step-up failure audit (migration 0006): append-only
 * owner-audit row naming the actor, with the sanitised action
 * context in detail. Params: auditId, actorId, action
 * ('step-up-failed' | 'step-up-rate-limited'), detail. Gated on the
 * actor still being an OWNER row; identical for both owners. */
export const STEP_UP_AUDIT_SQL = `
INSERT INTO workbench_owner_audit (id, request_id, actor_id, target_id, action, detail)
SELECT $1, NULL, u.id, u.id, $3, $4 FROM workbench_users u
WHERE u.id = $2 AND u.role = 'OWNER'
RETURNING id`
/** Atomic fixed-window rate-limit reservation (params: keyHash,
 * windowSeconds). Returns the reserved count + window identity so a
 * success can release exactly its own reservation; an expired window
 * restarts at 1 in the same statement (real rollover, #84 P2). */
export const RATE_LIMIT_RESERVE_SQL = `
INSERT INTO workbench_rate_limits (key_hash, window_start, count)
VALUES ($1, NOW(), 1)
ON CONFLICT (key_hash) DO UPDATE SET
  count = CASE WHEN workbench_rate_limits.window_start <= NOW() - make_interval(secs => $2)
               THEN 1 ELSE workbench_rate_limits.count + 1 END,
  window_start = CASE WHEN workbench_rate_limits.window_start <= NOW() - make_interval(secs => $2)
               THEN NOW() ELSE workbench_rate_limits.window_start END
RETURNING count, window_start`

/** Release one reservation in its own window only (params: keyHash,
 * windowStart); a rolled-over window is never decremented. */
export const RATE_LIMIT_RELEASE_SQL = `
UPDATE workbench_rate_limits SET count = count - 1
WHERE key_hash = $1 AND window_start = $2 AND count > 0
RETURNING count, window_start`

/** Current unexpired reservation state (params: keyHash,
 * windowSeconds), for reconciling an ambiguous reserve outcome
 * (R546-3): a reserve call that threw may still have committed. */
export const RATE_LIMIT_STATE_SQL = `
SELECT count, window_start FROM workbench_rate_limits
WHERE key_hash = $1
  AND window_start > NOW() - make_interval(secs => $2)`

/** Canonical window identity (R551F-3): equivalent timestamp
 * representations of one instant map to one identity; missing or
 * unparseable identity is rejected at the seam, never aliased to a
 * shared "unknown" bucket. */
export function canonicalWindowStart(windowStart: string | null | undefined): string {
  if (typeof windowStart !== "string" || !windowStart.trim())
    throw new Error("rate-limit window identity is required")
  // R551L-4: Date.parse aliases out-of-domain instants
  // (2027-02-30 -> 2027-03-02); require strict ISO shape and a
  // real calendar date/time so distinct windows never alias.
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:?\d{2})$/
    .exec(windowStart.trim())
  if (!m) throw new Error("rate-limit window identity is invalid")
  const [, y, mo, d, h, mi, sec] = m
  const probe = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +sec))
  if (probe.getUTCFullYear() !== +y || probe.getUTCMonth() !== +mo - 1 ||
      probe.getUTCDate() !== +d || probe.getUTCHours() !== +h ||
      probe.getUTCMinutes() !== +mi || probe.getUTCSeconds() !== +sec)
    throw new Error("rate-limit window identity is invalid")
  const ms = Date.parse(windowStart)
  if (!Number.isFinite(ms))
    throw new Error("rate-limit window identity is invalid")
  return new Date(ms).toISOString()
}
/** Fault-budget key for one actor + main window (R551C-4/R551F-3). */
export function stepUpFaultBudgetKey(
  actorId: string, mainWindowStart: string | null | undefined,
): string {
  return `stepup-fault:${actorId}:${canonicalWindowStart(mainWindowStart)}`
}
/** Bounded cleanup of expired rate-limit rows (R551F-3): every
 * limiter window in the app is <= 1h, so rows whose window started
 * over 2h ago can never be counted again (a later reserve would
 * restart them); deleting a bounded batch keeps per-window
 * fault-budget/attempt rows from accumulating without limit. */
export const RATE_LIMIT_CLEANUP_SQL = `
DELETE FROM workbench_rate_limits
WHERE key_hash IN (
  SELECT key_hash FROM workbench_rate_limits
  WHERE window_start <= NOW() - interval '2 hours' LIMIT 500)
RETURNING key_hash`
/** Reserve + durable attempt evidence in ONE statement (R551F-2):
 * the marker row (params: $3 attempt key hash) is written in the
 * same atomic statement as the reservation and records the exact
 * reserved count, so a reserve whose response is lost can be
 * reconciled unambiguously: marker count = this attempt committed
 * at that count; no marker = it never committed. The marker key
 * binds actor + attempt and is never overwritten (R551K-4), so a
 * later attempt cannot misattribute an earlier crossing. Params:
 * keyHash,windowSeconds,attemptKeyHash. */
export const RATE_LIMIT_RESERVE_ATTEMPT_SQL = `
WITH reserved AS (
  INSERT INTO workbench_rate_limits (key_hash, window_start, count)
  VALUES ($1, NOW(), 1)
  ON CONFLICT (key_hash) DO UPDATE SET
    count = CASE WHEN workbench_rate_limits.window_start <= NOW() - make_interval(secs => $2)
                 THEN 1 ELSE workbench_rate_limits.count + 1 END,
    window_start = CASE WHEN workbench_rate_limits.window_start <= NOW() - make_interval(secs => $2)
                 THEN NOW() ELSE workbench_rate_limits.window_start END
  RETURNING count, window_start
), marker AS (
  INSERT INTO workbench_rate_limits (key_hash, window_start, count)
  SELECT $3, window_start, count FROM reserved
  ON CONFLICT (key_hash) DO NOTHING
  RETURNING count
)
SELECT reserved.count, reserved.window_start,
       EXISTS (SELECT 1 FROM marker) AS marker_written
FROM reserved`
/** Parse a reserve-attempt RETURNING row (R571P-5): the exact
 * reserved count/window plus whether THIS attempt's evidence
 * marker was written. marker_written=false means the attempt
 * identity collided with a pre-existing (stale/reused) marker:
 * the exact count still governs disposition, the collision is
 * signalled, and the stale marker is never read as evidence. */
export function parseRateLimitReserveAttemptRow(
  row: { count?: unknown; window_start?: unknown;
         marker_written?: unknown } | null | undefined,
): { count: number; windowStart: string; markerCollision: boolean } {
  const { count, windowStart } = parseRateLimitReserveRow(row)
  if (typeof row?.marker_written !== "boolean")
    throw new Error("rate-limit reserve returned no marker outcome")
  return { count, windowStart, markerCollision: !row.marker_written }
}
/** Attempt-evidence read (params: attemptKeyHash). No expiry
 * filter: the marker's own window identity is the evidence. */
export const RATE_LIMIT_ATTEMPT_STATE_SQL = `
SELECT count, window_start FROM workbench_rate_limits WHERE key_hash = $1`
/** Attempt evidence bound to the CURRENT main window (R571P-5;
 * params: attemptKeyHash,mainKeyHash,windowSeconds): the marker
 * plus the live main-window row, so reconciliation can reject
 * stale evidence from an earlier window instead of trusting its
 * count alone. */
export const RATE_LIMIT_ATTEMPT_EVIDENCE_SQL = `
SELECT m.count, m.window_start,
       c.count AS current_count, c.window_start AS current_window_start
FROM workbench_rate_limits m
LEFT JOIN workbench_rate_limits c
  ON c.key_hash = $2
 AND c.window_start > NOW() - make_interval(secs => $3)
WHERE m.key_hash = $1`
export type AttemptEvidence = {
  count: number; windowStart: string | null
  currentCount?: number | null; currentWindowStart?: string | null
}
/** Parse an attempt-evidence row, preserving raw count shape so
 * the flow's shape validation (R551J-4) still sees malformed
 * values instead of a parser silently coercing them. */
export function parseAttemptEvidenceRow(
  row: { count?: unknown; window_start?: unknown;
         current_count?: unknown; current_window_start?: unknown },
): AttemptEvidence {
  // R581-1133-1: preserve SQL NULL vs invalid. Only an exact null
  // is null (legitimate no-live-successor); undefined/empty/
  // non-string/unparseable becomes undefined, which grace rejects
  // as shape-invalid instead of reading as no successor.
  const iso = (v: unknown): string | null | undefined =>
    v === null ? null
    : v instanceof Date && Number.isFinite(v.getTime()) ? v.toISOString()
    : typeof v === "string" && v && Number.isFinite(Date.parse(v)) ? v
    : undefined
  return {
    count: row.count as number,
    windowStart: iso(row.window_start) ?? null,
    // Exact null pairs with null window; undefined stays invalid.
    currentCount: row.current_count === undefined
      ? undefined : row.current_count as number | null,
    currentWindowStart: iso(row.current_window_start),
  }
}

/** Step-up password hash for an Active OWNER not in forced rotation. */
export const STEP_UP_PASSWORD_HASH_SQL = `
SELECT password_hash FROM workbench_users
WHERE id = $1 AND role = 'OWNER' AND status = 'Active'
  AND must_change_password = FALSE LIMIT 1`

export type StepUpActor = { id: string; role: string; status: string }
export type StepUpDeps = {
  reserve: (actorId: string, attemptId: string) =>
    Promise<{ count: number; windowStart: string | null;
              markerCollision?: boolean }>
  release: (actorId: string, windowStart: string | null) => Promise<boolean>
  passwordHash: (actorId: string) => Promise<string | null>
  comparePassword: (password: string, hash: string) => Promise<boolean>
  audit: (actorId: string, action: string, context: string) => Promise<void>
  /** Must return delivery counts; incomplete delivery is signalled
   * by the flow (R546-1), so a never-throwing production adapter
   * cannot lose a cap notification silently. */
  notifyThreshold: (actorId: string, context: string) => Promise<NotifyDelivery>
  /** Count one infrastructure fault on the separate fault budget
   * (R546-4); returns the fault count in the current window. */
  reserveFault: (actorId: string, mainWindowStart: string | null) => Promise<{ count: number; windowStart: string | null }>
  /** Read this attempt's durable reserve evidence (R551F-2) to
   * reconcile an ambiguous reserve outcome; null when the reserve
   * never committed. */
  attemptEvidence: (actorId: string, attemptId: string) =>
    Promise<AttemptEvidence | null>
  dummyHash: string
  logFailure?: (actorId: string, context: string, reason: string) => void
  /** Reliable operational signal for audit/notify/release/reserve
   * failures (console.error event in production). Best-effort: a
   * throwing signal must never suppress audit/notification or turn
   * a failure into a success. */
  logOperational?: (event: string, actorId: string, context: string) => void
}
export type StepUpResult =
  | { ok: true }
  | { ok: false; reason: "unauthorized" | "required" }

/**
 * The actual step-up flow (#84 P2 seam): production auth-server wires
 * DB/bcrypt/outbox deps; integration tests wire the same production
 * SQL against a disposable DB. Failure-only cap: reserve atomically
 * (parallel guesses cannot exceed the cap), release on success and
 * on blocked attempts, fixed window never extended, blocked (21+)
 * never reach password comparison, threshold notification exactly
 * once per window, every failure/block durably audited. Identical
 * for both owners. Audit/notify failures never turn a failure into
 * a success (fail closed). R546: notification delivery counts are
 * checked, combined release faults at the cap notify, ambiguous
 * reserve outcomes are reconciled, and infrastructure faults have
 * a separate bounded budget.
 */
export async function verifyStepUpFlow(
  actor: StepUpActor | null | undefined,
  stepUpPassword: unknown,
  rawContext: string,
  deps: StepUpDeps,
): Promise<StepUpResult> {
  if (!actor || actor.role !== "OWNER" || actor.status !== "Active")
    return { ok: false, reason: "unauthorized" }
  if (!stepUpPasswordAcceptable(stepUpPassword))
    return { ok: false, reason: "required" }
  const context = sanitizeAuditDetail(rawContext)
  // Best-effort logging: a throwing logger/signal can never suppress
  // durable audit or threshold notification (GPT 8290521018 P2).
  const logFailure = (reason: string) => {
    try { deps.logFailure?.(actor.id, context, reason) } catch { /* best-effort */ }
  }
  const logOperational = (event: string) => {
    try { deps.logOperational?.(event, actor.id, context) } catch { /* best-effort */ }
  }
  const audit = async (action: string, detail: string) => {
    try { await deps.audit(actor.id, action, detail) }
    catch { logOperational("workbench-stepup-audit-failed") }
  }
  // Returns whether the release actually succeeded: combined faults
  // (R546-2) must know the reservation is still held.
  const release = async (windowStart: string | null): Promise<boolean> => {
    try {
      if (await deps.release(actor.id, windowStart)) return true
      logOperational("workbench-stepup-release-failed"); return false
    } catch { logOperational("workbench-stepup-release-failed"); return false }
  }
  // Threshold notification with delivery-count check (R546-1): a
  // never-throwing adapter returning zero/partial delivery signals
  // exactly like a throwing one. Never turns failure into success.
  const notifyThreshold = async () => {
    try {
      const delivery = await deps.notifyThreshold(actor.id, context)
      if (notifyDeliveryIncomplete(delivery))
        logOperational("workbench-stepup-notify-failed")
    } catch { logOperational("workbench-stepup-notify-failed") }
  }
  const attemptId = crypto.randomUUID()
  let reservation: { count: number; windowStart: string | null;
                     markerCollision?: boolean }
  try {
    reservation = await deps.reserve(actor.id, attemptId)
    // Marker collision (R571P-5): a stale/reused attempt identity
    // left its marker in place. Signal it and proceed on the
    // EXACT reserved count below; the stale marker is never
    // consulted as evidence for this attempt.
    if (reservation.markerCollision === true)
      logOperational("workbench-stepup-attempt-marker-collision")
    // Empty/malformed reserve result fails closed (R546-3), never
    // count 0: that is indistinguishable from a first reservation.
    // R566N-1: window must be a real, live instant -- a future
    // or long-expired window is stale/forged evidence and the
    // attempt fails closed via reconciliation, never compare.
    const reserveWindowMs = reservation.windowStart
      ? Date.parse(reservation.windowStart) : Number.NaN
    if (!Number.isInteger(reservation.count) || reservation.count < 1 ||
        !reservation.windowStart || !Number.isFinite(reserveWindowMs) ||
        reserveWindowMs > Date.now() + 60_000 ||
        Date.now() - reserveWindowMs >= STEP_UP_WINDOW_SECONDS * 1000 + 300_000)
      throw new Error("rate-limit reserve returned no valid row")
  } catch {
    // Ambiguous outcome (R546-3/R551F-2): a thrown reserve may have
    // committed and lost its response. Reconcile from this attempt's
    // durable evidence marker (written atomically with the reserve),
    // never from pre/post count inference: marker count exactly at
    // the cap proves THIS attempt crossed the threshold, so notify
    // once; no marker proves no commit, so no false cap alert;
    // counts above the cap already crossed on an earlier attempt.
    // Evidence-read failure is signalled, never silently degraded
    // into a duplicate/false alert.
    logFailure("reserve-fault")
    logOperational("workbench-stepup-reserve-failed")
    logOperational("workbench-stepup-reserve-ambiguous")
    await audit("step-up-failed", `${context} fault:reserve-ambiguous`.trim())
    try {
      const evidence = await deps.attemptEvidence(actor.id, attemptId)
      // Shape- and window-validate evidence (R551J-4/R571P-5): a
      // string/NaN/fractional count, missing/unparseable window,
      // a window no longer live, or a window that is not the
      // current main window is stale/reused evidence -- signal
      // reconcile failure, never notify (or mask) from it.
      if (evidence !== null) {
        const windowMs = evidence.windowStart
          ? Date.parse(evidence.windowStart) : Number.NaN
        const ageMs = Date.now() - windowMs
        const currentMs = evidence.currentWindowStart
          ? Date.parse(evidence.currentWindowStart) : Number.NaN
        const currentMismatch =
          evidence.currentWindowStart !== undefined &&
          (evidence.currentWindowStart === null ||
           !Number.isFinite(currentMs) ||
           canonicalWindowStart(evidence.currentWindowStart) !==
             canonicalWindowStart(evidence.windowStart))
        // R576F-1: bounded reconcile grace. A reserve committing at
        // exactly the cap in a window's last seconds, response lost,
        // reads back after rollover: marker window just expired and
        // current window is its successor (or no live row yet).
        // That genuine crossing still notifies within the grace;
        // older evidence, a current window that PREDATES the
        // marker, or non-cap mismatch remains stale/rejected.
        const GRACE_MS = 300_000
        // R585-1: grace only for a genuine rollover -- current
        // window absent (null, no live successor row yet) or a
        // successor starting at/after the marker window's end and
        // not future-dated beyond clock skew. An overlapping
        // current window, a future current window, or an
        // undefined current window is mismatched/stale evidence.
        // R581-1130-2 + R581-1146-1: currentCount must pair with
        // the current window shape -- null window requires SQL NULL
        // count; a successor requires an integer count >= 0. Zero
        // (all successor reserves released) and transient counts
        // above cap (concurrent blocked reserves not yet released)
        // are genuine shapes and must not suppress the alert; the
        // marker count at exactly cap is the alert authority, so
        // currentCount is pairing sanity only, never a bound.
        const currentCountValid =
          evidence.currentWindowStart === null
            ? evidence.currentCount === null
            : Number.isInteger(evidence.currentCount) &&
              (evidence.currentCount as number) >= 0
        const boundaryGrace =
          evidence.count === STEP_UP_MAX_ATTEMPTS &&
          ageMs >= STEP_UP_WINDOW_SECONDS * 1000 &&
          ageMs < STEP_UP_WINDOW_SECONDS * 1000 + GRACE_MS &&
          currentCountValid &&
          (evidence.currentWindowStart === null ||
           (Number.isFinite(currentMs) &&
            currentMs >= windowMs + STEP_UP_WINDOW_SECONDS * 1000 &&
            currentMs <= Date.now() + 60_000))
        if (!Number.isInteger(evidence.count) || evidence.count < 1 ||
            !Number.isFinite(windowMs) || ageMs < -60_000 ||
            (!boundaryGrace &&
             (ageMs >= STEP_UP_WINDOW_SECONDS * 1000 || currentMismatch)))
          throw new Error("attempt evidence stale or shape invalid")
      }
      if (evidence && evidence.count === STEP_UP_MAX_ATTEMPTS)
        await notifyThreshold()
    } catch { logOperational("workbench-stepup-reserve-reconcile-failed") }
    return { ok: false, reason: "required" }
  }
  const disposition = stepUpAttemptDisposition(reservation.count)
  if (disposition.blocked) {
    // Release is retried on every blocked attempt, so a transient
    // release fault self-heals the inflated count; no repeat
    // threshold notification (already sent at the crossing, or its
    // failure was signalled then). Recovery is window expiry.
    await release(reservation.windowStart)
    logFailure("rate-limited")
    await audit(disposition.auditAction, context)
    return { ok: false, reason: "required" }
  }
  let hash: string | null
  let ok = false
  let faultStage = "password-hash"
  try {
    hash = await deps.passwordHash(actor.id)
    faultStage = "compare"
    // R566N-4: exact boolean true only; truthy seam values
    // and empty hash never authenticate.
    ok = (await deps.comparePassword(stepUpPassword, hash ?? deps.dummyHash)) === true
  } catch {
    // Infrastructure fault, not a mismatch. Within the separate
    // fault budget (R546-4) the reservation is window-fenced
    // released so the cap is not burned and a later real 20th
    // failure still notifies once. Beyond the budget -- or if the
    // budget itself cannot be counted -- the reservation is
    // retained (fail closed), bounding repeated faults by the main
    // cap. Combined fault (R546-2): if the reservation ends up held
    // at the cap (release failed or budget exhausted), owners are
    // notified now rather than left capped silently.
    let withinBudget = false
    let budgetNote = ""
    try {
      const fault = await deps.reserveFault(actor.id, reservation.windowStart)
      // R566N-2: fault-budget window must be a live instant
      // (its key already binds it to the main window); a stale/
      // future window proves nothing about this reservation --
      // treat as unavailable (held, fail closed), never release.
      const faultWindowMs = fault.windowStart
        ? Date.parse(fault.windowStart) : Number.NaN
      // WB101: fault window must canonically EQUAL the main
      // reservation window, not merely be fresh -- a mismatched
      // (e.g. prior-window) budget proves nothing about this
      // reservation, so it is unavailable and the slot is held.
      if (!Number.isInteger(fault.count) || fault.count < 1 ||
          canonicalWindowStart(fault.windowStart) !==
            canonicalWindowStart(reservation.windowStart) ||
          !Number.isFinite(faultWindowMs) ||
          faultWindowMs > Date.now() + 60_000 ||
          Date.now() - faultWindowMs >= STEP_UP_WINDOW_SECONDS * 1000 + 60_000)
        throw new Error("fault budget returned no valid row")
      withinBudget = fault.count <= STEP_UP_FAULT_MAX_ATTEMPTS
      if (!withinBudget) {
        budgetNote = " fault-budget-exhausted"
        logOperational("workbench-stepup-fault-budget-exhausted")
      }
    } catch {
      budgetNote = " fault-budget-unavailable"
      logOperational("workbench-stepup-fault-budget-failed")
    }
    let held = !withinBudget
    if (withinBudget && !(await release(reservation.windowStart))) held = true
    logFailure("fault")
    logOperational("workbench-stepup-fault")
    await audit("step-up-failed",
      `${context} fault:${faultStage}${budgetNote}${held ? " reservation-held" : ""}`.trim())
    if (held && reservation.count >= STEP_UP_MAX_ATTEMPTS)
      await notifyThreshold()
    return { ok: false, reason: "required" }
  }
  if (typeof hash === "string" && hash.length > 0 && ok) {
    // Success still succeeds if release fails, but repeated
    // success+release failures accumulate toward the cap (R546-2):
    // when the held reservation reaches the cap, notify owners
    // instead of silently locking the legitimate owner out.
    const released = await release(reservation.windowStart)
    if (!released && reservation.count >= STEP_UP_MAX_ATTEMPTS)
      await notifyThreshold()
    return { ok: true }
  }
  logFailure("mismatch")
  await audit(disposition.auditAction, context)
  if (disposition.notifyThreshold) await notifyThreshold()
  return { ok: false, reason: "required" }
}


/**
 * Persisted purpose discriminator for workbench_password_resets rows
 * (migration 0002_password_reset_purpose). A token minted for one
 * purpose can never be consumed by the other flow, even if the
 * account state changes between issuance and consumption:
 * - FORCED_FIRST_LOGIN: issued only after temporary password + OTP;
 *   consumable only while the account is Active and still flagged
 *   must_change_password.
 * - FORGOT_PASSWORD: emailed link issued only to an eligible Active
 *   account (not in forced change); consumable only while the
 *   account is still Active and not in forced change.
 */
export type PasswordResetPurpose = "FORCED_FIRST_LOGIN" | "FORGOT_PASSWORD"
export const PASSWORD_RESET_PURPOSES: readonly PasswordResetPurpose[] = [
  "FORCED_FIRST_LOGIN",
  "FORGOT_PASSWORD",
]
export function isPasswordResetPurpose(value: unknown): value is PasswordResetPurpose {
  return value === "FORCED_FIRST_LOGIN" || value === "FORGOT_PASSWORD"
}

export type PasswordResetState = {
  expiresAtMs: number
  used: boolean
  mustChangePassword: boolean
  status: string
  /** Purpose persisted on the token row at issuance. */
  purpose: string
  /** Purpose of the flow attempting consumption. */
  expectedPurpose: PasswordResetPurpose
}

/**
 * Pure gate for consuming a reset challenge. Cross-purpose tokens are
 * rejected, and the account state is re-checked at consumption time
 * (not just at issuance), so a state change after issuance — e.g. a
 * forgot-password token whose account entered forced change, or a
 * forced token whose flag was cleared — cannot be consumed.
 * Non-Active accounts never reset.
 */
export function passwordResetRejection(state: PasswordResetState, nowMs: number = Date.now()): string | null {
  if (state.used) return "This password-change link was already used. Sign in again."
  if (state.expiresAtMs <= nowMs) return "This password-change step expired. Sign in again."
  if (state.purpose !== state.expectedPurpose)
    return "This password-change step is not valid for this flow. Sign in again."
  if (state.status !== "Active")
    return "Password change is not available for this account. Sign in again."
  if (state.expectedPurpose === "FORCED_FIRST_LOGIN" && !state.mustChangePassword)
    return "Password change is not required for this account. Sign in again."
  if (state.expectedPurpose === "FORGOT_PASSWORD" && state.mustChangePassword)
    return "Password change is not available for this account. Sign in again."
  return null
}

/** Forgot-password email only for Active accounts not in forced-change:
 *  a temporary-password account must finish temp+OTP first, so the
 *  emailed link can never bypass that gate. Generic response either way. */
export function forgotPasswordEligible(account: { status: string; mustChangePassword: boolean } | null | undefined): boolean {
  return Boolean(account && account.status === "Active" && !account.mustChangePassword)
}

export const FORGOT_PASSWORD_GENERIC_MESSAGE =
  "If an active account exists for that email, a password-reset link has been sent. It expires in 15 minutes."

/**
 * Option C equal-owner governance (owner-confirmed 2027-01-01: both
 * owners have the same permission; a promoted owner is NOT lesser.
 * GPT ratification G-Q2-1..9 still owed -- this is a draft for
 * review, not a claim of ratification).
 *
 * Parity: authority keys off role='OWNER' alone everywhere
 * (lib/permissions.ts, requireRole, this module). No owner row is
 * distinguished as original vs promoted; either owner may initiate
 * every guarded action below under identical rules.
 *
 * Guards, symmetric for both owners:
 *   - Cap: at most OWNER_CAP (2) Active OWNERs, re-checked inside
 *     every transition statement, which MUST run as the second
 *     statement of a transaction whose first statement is
 *     OWNER_GOVERNANCE_LOCK_SQL (see its doc: a same-statement lock
 *     CTE does not serialise the counts). Concurrent promotions
 *     therefore cannot both pass the cap check. No onward chain
 *     minting past the cap.
 *   - Active-account-first: only an Active MANAGER/EMPLOYEE (not in
 *     forced password change) may be promoted. Pending accounts are
 *     approved to Active first through the normal queue.
 *   - Two-phase + cooling-off: initiation (step-up password re-auth
 *     in lib/auth-server.ts) creates a request executable only after
 *     24h and within 7 days; execution needs fresh step-up again.
 *   - Countersign: demotion requires the OTHER owner to countersign
 *     (self-demotion: the remaining owner; demoting the other: that
 *     owner consents). R581-1146-2: the seat is enforced in SQL, so
 *     a third owner (legacy/direct-DB cap bypass) cannot countersign
 *     or execute a demote-other without the target's consent. Promotion bootstrap has exactly one owner by
 *     construction (cap 2, target not yet owner), so no second owner
 *     exists to countersign; step-up + cooling-off + notify-both +
 *     veto-by-rejection substitute, documented for GPT ratification.
 *     After promotion both owners are equal, including initiating a
 *     demotion/promotion under these same rules.
 *   - Demotion guard: never below 1 owner (demotion requires >=2),
 *     demoted role is MANAGER, target sessions/approval tokens/
 *     OTPs/reset tokens are revoked in the same statement (session
 *     rotation; password itself is never set by another person).
 *   - Durable audit: every initiation/countersign/rejection/
 *     execution inserts an append-only workbench_owner_audit row in
 *     the same statement as the transition (migration 0004, draft,
 *     not applied by this PR). Log-only audit is superseded.
 *   - Notification: lib/auth-server.ts emails both owners (and the
 *     target) via the existing fail-closed Resend path; mail failure
 *     never rolls back or fakes a transition.
 */
export const OWNER_CAP = 2
export const OWNER_COOLING_OFF_MS = 24 * 60 * 60 * 1000
export const OWNER_CHANGE_REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000

export type OwnerPromotionActor = { id: string; role: string; status: string }
export type OwnerPromotionTarget = {
  id: string
  role: string
  status: string
  mustChangePassword: boolean
}
export type OwnerPromotionDecision =
  | { kind: "promote"; fromRole: string; fromStatus: string }
  | { kind: "already-owner" }
  | {
      kind: "denied"
      reason:
        | "actor-not-owner"
        | "target-not-found"
        | "target-ineligible"
        | "target-must-change-password"
        | "owner-cap-reached"
    }

export function ownerPromotionDecision(
  actor: OwnerPromotionActor,
  target: OwnerPromotionTarget | null | undefined,
  ownerCount: number = 1,
): OwnerPromotionDecision {
  if (!actor || actor.role !== "OWNER" || actor.status !== "Active")
    return { kind: "denied", reason: "actor-not-owner" }
  if (!target) return { kind: "denied", reason: "target-not-found" }
  if (target.status === "Active" && target.role === "OWNER") return { kind: "already-owner" }
  if (target.mustChangePassword)
    return { kind: "denied", reason: "target-must-change-password" }
  if (target.id === actor.id) return { kind: "denied", reason: "target-ineligible" }
  // Active-account-first: Pending/Rejected/Disabled/Unverified and
  // unknown roles fail closed.
  const eligible =
    target.status === "Active" && (target.role === "MANAGER" || target.role === "EMPLOYEE")
  if (!eligible) return { kind: "denied", reason: "target-ineligible" }
  if (!Number.isInteger(ownerCount) || ownerCount < 1 || ownerCount >= OWNER_CAP)
    return { kind: "denied", reason: "owner-cap-reached" }
  return { kind: "promote", fromRole: target.role, fromStatus: target.status }
}

export type OwnerDemotionDecision =
  | { kind: "demote" }
  | { kind: "denied"; reason: "actor-not-owner" | "target-not-owner" | "last-owner" }

export function ownerDemotionDecision(
  actor: OwnerPromotionActor,
  target: OwnerPromotionTarget | null | undefined,
  ownerCount: number,
): OwnerDemotionDecision {
  if (!actor || actor.role !== "OWNER" || actor.status !== "Active")
    return { kind: "denied", reason: "actor-not-owner" }
  if (!target || target.status !== "Active" || target.role !== "OWNER")
    return { kind: "denied", reason: "target-not-owner" }
  if (!Number.isInteger(ownerCount) || ownerCount < 2)
    return { kind: "denied", reason: "last-owner" }
  return { kind: "demote" }
}

/**
 * Advisory transaction lock serialising ALL owner-governance
 * statements (initiate / countersign / reject / execute promotion /
 * execute demotion). Held until the transaction commits or rolls
 * back (pg_advisory_xact_lock), so exactly one governance
 * transaction is between lock acquisition and commit at a time.
 *
 * EXECUTION CONTRACT (GPT P1, PR #74): this lock MUST be executed
 * as a SEPARATE FIRST STATEMENT of the same transaction, and the
 * governance statement as the SECOND statement -- never folded
 * into the governance statement as a CTE, and the governance
 * statement must never run standalone. Under READ COMMITTED each
 * statement takes its snapshot when it starts: with the lock as a
 * CTE of the same statement, the owner/live-request counts are
 * read from the snapshot taken BEFORE the lock wait, so two
 * concurrent statements could both observe owner_count=1 (or >=2
 * for demotion) and both pass the cap-2 / last-owner guards. As a
 * separate first statement, the lock wait happens first; the
 * governance statement then starts -- and snapshots -- only after
 * the previous governance transaction has committed, so its counts
 * include that transaction's transition. lib/auth-server.ts
 * runOwnerGovernance() is the only production execution path.
 */
export const OWNER_GOVERNANCE_LOCK_SQL =
  `SELECT pg_advisory_xact_lock(hashtext('workbench-owner-governance'))`

/**
 * Initiate a promote/demote request. Params:
 * $1 requestId, $2 auditId, $3 actorId, $4 targetId, $5 kind,
 * $6 denialAuditId (denial audited when actor is an owner and the
 * target exists; non-owner attempts write no audit row).
 * Second statement after OWNER_GOVERNANCE_LOCK_SQL in the same
 * transaction (see its doc): actor/target/cap eligibility, request
 * insert (not_before = NOW()+24h cooling-off, expires +7d) and
 * audit insert commit or fail together. Step-up re-auth is
 * verified by the caller immediately before; authority is
 * re-verified here from the DB row.
 */
export const OWNER_CHANGE_INITIATE_SQL = `
WITH actor AS (
  SELECT id FROM workbench_users
  WHERE id = $3 AND role = 'OWNER' AND status = 'Active'
    AND must_change_password = FALSE
),
target AS (
  SELECT id, name, email, role AS from_role, status AS from_status,
         must_change_password
  FROM workbench_users WHERE id = $4 FOR UPDATE
),
counts AS (
  SELECT
    (SELECT COUNT(*)::int FROM workbench_users
      WHERE role = 'OWNER' AND status = 'Active') AS owner_count,
    (SELECT COUNT(*)::int FROM workbench_owner_change_requests
      WHERE kind = 'promote' AND status IN ('pending', 'countersigned')
        AND expires_at > NOW()) AS live_promotes
),
eligible AS (
  SELECT t.id FROM target t, actor a, counts c
  WHERE t.must_change_password = FALSE
    -- At most one live request per target (#78 P2-1): duplicates
    -- refuse cleanly here instead of throwing on the live-target
    -- unique index (migration 0004). An expired-but-live-status row
    -- also blocks until an owner rejects it (fail closed).
    AND NOT EXISTS (SELECT 1 FROM workbench_owner_change_requests r
      WHERE r.target_id = t.id AND r.status IN ('pending', 'countersigned'))
    AND (($5 = 'promote' AND t.id <> a.id AND t.from_status = 'Active'
          AND t.from_role IN ('MANAGER', 'EMPLOYEE')
          AND c.owner_count < ${OWNER_CAP}
          AND c.owner_count + c.live_promotes < ${OWNER_CAP})
      OR ($5 = 'demote' AND t.from_status = 'Active'
          AND t.from_role = 'OWNER' AND c.owner_count >= 2))
),
ins AS (
  INSERT INTO workbench_owner_change_requests
    (id, kind, initiator_id, target_id, status, not_before, expires_at)
  SELECT $1, $5, $3, eligible.id, 'pending',
         NOW() + interval '24 hours', NOW() + interval '7 days'
  FROM eligible RETURNING id, not_before, expires_at
),
audit AS (
  INSERT INTO workbench_owner_audit
    (id, request_id, actor_id, target_id, action, from_role, to_role, from_status, to_status)
  SELECT $2, ins.id, $3, t.id,
         CASE WHEN $5 = 'promote' THEN 'promote-initiated' ELSE 'demote-initiated' END,
         t.from_role, CASE WHEN $5 = 'promote' THEN 'OWNER' ELSE 'MANAGER' END,
         t.from_status, 'Active'
  FROM ins, target t RETURNING id
),
denial_audit AS (
  INSERT INTO workbench_owner_audit
    (id, request_id, actor_id, target_id, action, from_role, to_role, from_status, to_status)
  SELECT $6, NULL, $3, t.id,
         CASE WHEN $5 = 'promote' THEN 'promote-initiate-denied'
              ELSE 'demote-initiate-denied' END,
         t.from_role, CASE WHEN $5 = 'promote' THEN 'OWNER' ELSE 'MANAGER' END,
         t.from_status, 'Active'
  FROM actor a, target t
  WHERE NOT EXISTS (SELECT 1 FROM ins) RETURNING id
)
SELECT
  EXISTS (SELECT 1 FROM actor) AS actor_is_owner,
  t.id AS target_id, t.name AS target_name, t.email AS target_email,
  t.from_role, t.from_status, t.must_change_password,
  (SELECT owner_count FROM counts) AS owner_count,
  EXISTS (SELECT 1 FROM ins) AS initiated,
  (SELECT not_before FROM ins) AS not_before,
  (SELECT expires_at FROM ins) AS expires_at
FROM (SELECT 1) AS one LEFT JOIN target t ON TRUE`

/**
 * Countersign a demotion. Params: $1 requestId, $2 auditId,
 * $3 actorId, $4 denialAuditId.
 * Second statement after OWNER_GOVERNANCE_LOCK_SQL in the same
 * transaction (see its doc).
 * Only the owner who did not initiate may countersign (for
 * demote-other that is the target owner consenting; for self-demote
 * the remaining owner). Promotion requests cannot be countersigned
 * (bootstrap has no second owner; see header).
 */
export const OWNER_CHANGE_COUNTERSIGN_SQL = `
WITH actor AS (
  SELECT id FROM workbench_users
  WHERE id = $3 AND role = 'OWNER' AND status = 'Active'
    AND must_change_password = FALSE
),
req AS (
  SELECT r.id, r.initiator_id, r.target_id FROM workbench_owner_change_requests r, actor a
  WHERE r.id = $1 AND r.kind = 'demote' AND r.status = 'pending'
    AND r.initiator_id <> a.id AND r.expires_at > NOW()
    -- R581-1146-2 target-consent seat: the countersigner must be
    -- the target owner consenting (demote-other) or, for
    -- self-demotion, another owner. Under cap-2 that is the only
    -- non-initiator; if a third owner exists (legacy/direct-DB cap
    -- bypass) they cannot countersign away the target's consent.
    AND (a.id = r.target_id OR r.initiator_id = r.target_id)
    -- Stale-request guards (#78 P2-1): initiator and target must
    -- still be Active OWNERs (not in forced rotation) and demotion
    -- must not strand a last owner.
    AND EXISTS (SELECT 1 FROM workbench_users u WHERE u.id = r.initiator_id
      AND u.role = 'OWNER' AND u.status = 'Active' AND u.must_change_password = FALSE)
    AND EXISTS (SELECT 1 FROM workbench_users u WHERE u.id = r.target_id
      AND u.role = 'OWNER' AND u.status = 'Active')
    AND (SELECT COUNT(*) FROM workbench_users
          WHERE role = 'OWNER' AND status = 'Active') >= 2
  FOR UPDATE OF r
),
req_any AS (
  SELECT r.target_id, u.name AS target_name, u.email AS target_email
  FROM workbench_owner_change_requests r
  LEFT JOIN workbench_users u ON u.id = r.target_id WHERE r.id = $1
),
upd AS (
  UPDATE workbench_owner_change_requests r
  SET status = 'countersigned', countersigner_id = $3
  FROM req WHERE r.id = req.id RETURNING r.id, r.target_id
),
audit AS (
  INSERT INTO workbench_owner_audit
    (id, request_id, actor_id, target_id, action, from_role, to_role)
  SELECT $2, upd.id, $3, upd.target_id, 'demote-countersigned', 'OWNER', 'MANAGER'
  FROM upd RETURNING id
),
denial_audit AS (
  INSERT INTO workbench_owner_audit
    (id, request_id, actor_id, target_id, action, from_role, to_role)
  SELECT $4, $1, $3, req_any.target_id, 'demote-countersign-denied',
         'OWNER', 'MANAGER'
  FROM actor a, req_any
  WHERE NOT EXISTS (SELECT 1 FROM upd) RETURNING id
)
SELECT EXISTS (SELECT 1 FROM actor) AS actor_is_owner,
       EXISTS (SELECT 1 FROM upd) AS countersigned,
       (SELECT target_id FROM upd) AS target_id,
       (SELECT target_name FROM req_any) AS target_name,
       (SELECT target_email FROM req_any) AS target_email`

/**
 * Reject/cancel a live request. Params: $1 requestId, $2 auditId,
 * $3 actorId, $4 denialAuditId. Second statement after OWNER_GOVERNANCE_LOCK_SQL in
 * the same transaction (see its doc). Any Active OWNER may reject
 * (initiator cancels, the other owner vetoes during cooling-off) -- symmetric by design.
 */
export const OWNER_CHANGE_REJECT_SQL = `
WITH actor AS (
  SELECT id FROM workbench_users
  WHERE id = $3 AND role = 'OWNER' AND status = 'Active'
    AND must_change_password = FALSE
),
req AS (
  SELECT r.id, r.target_id, r.kind FROM workbench_owner_change_requests r, actor a
  WHERE r.id = $1 AND r.status IN ('pending', 'countersigned')
  FOR UPDATE OF r
),
req_any AS (
  SELECT r.target_id, u.name AS target_name, u.email AS target_email
  FROM workbench_owner_change_requests r
  LEFT JOIN workbench_users u ON u.id = r.target_id WHERE r.id = $1
),
upd AS (
  UPDATE workbench_owner_change_requests r SET status = 'rejected'
  FROM req WHERE r.id = req.id RETURNING r.id, r.target_id, r.kind
),
audit AS (
  INSERT INTO workbench_owner_audit (id, request_id, actor_id, target_id, action)
  SELECT $2, upd.id, $3, upd.target_id, 'request-rejected' FROM upd RETURNING id
),
denial_audit AS (
  INSERT INTO workbench_owner_audit (id, request_id, actor_id, target_id, action)
  SELECT $4, $1, $3, req_any.target_id, 'request-reject-denied'
  FROM actor a, req_any
  WHERE NOT EXISTS (SELECT 1 FROM upd) RETURNING id
)
SELECT EXISTS (SELECT 1 FROM actor) AS actor_is_owner,
       EXISTS (SELECT 1 FROM upd) AS rejected,
       (SELECT target_id FROM upd) AS target_id,
       (SELECT kind FROM upd) AS kind,
       (SELECT target_name FROM req_any) AS target_name,
       (SELECT target_email FROM req_any) AS target_email`

/**
 * Execute a cooled-off promotion. Params:
 * $1 actorId (either Active OWNER; executor need not be the
 * initiator -- equal-owner execution parity), $2 targetId,
 * $3 requestId, $4 auditId, $5 denialAuditId.
 * Cap, eligibility, cooling-off and expiry are re-checked in this
 * statement, executed second after OWNER_GOVERNANCE_LOCK_SQL in
 * the same transaction (see its doc), atomically with the role
 * transition, session/token rotation, request completion and
 * audit insert.
 */
export const OWNER_PROMOTION_SQL = `
WITH actor AS (
  SELECT id FROM workbench_users
  WHERE id = $1 AND role = 'OWNER' AND status = 'Active'
    AND must_change_password = FALSE
),
target AS (
  SELECT id, name, email, role AS from_role, status AS from_status,
         must_change_password
  FROM workbench_users WHERE id = $2 FOR UPDATE
),
req AS (
  SELECT r.id FROM workbench_owner_change_requests r
  WHERE r.id = $3 AND r.kind = 'promote' AND r.status = 'pending'
    AND r.target_id = $2
    AND r.not_before <= NOW() AND r.expires_at > NOW()
    AND EXISTS (SELECT 1 FROM workbench_users u WHERE u.id = r.initiator_id
      AND u.role = 'OWNER' AND u.status = 'Active' AND u.must_change_password = FALSE)
  FOR UPDATE OF r
),
promoted AS (
  UPDATE workbench_users u
  -- Forced credential rotation (#78 P2-2): the pre-promotion
  -- password never becomes a live OWNER credential. Sessions are
  -- revoked below and getSession/step-up refuse must_change rows;
  -- the promoted owner sets a new password via the forced-reset
  -- login flow (password + emailed OTP) before any owner authority.
  SET role = 'OWNER', status = 'Active', must_change_password = TRUE,
      updated_at = NOW()
  FROM target t, actor a, req
  WHERE u.id = t.id AND t.id <> a.id AND t.from_status = 'Active'
    AND t.must_change_password = FALSE AND t.from_status = 'Active'
    AND t.from_role IN ('MANAGER', 'EMPLOYEE')
    AND (SELECT COUNT(*) FROM workbench_users
          WHERE role = 'OWNER' AND status = 'Active') < ${OWNER_CAP}
  RETURNING u.id
),
req_done AS (
  UPDATE workbench_owner_change_requests r
  SET status = 'executed', executed_at = NOW()
  FROM promoted WHERE r.id = $3 RETURNING r.id
),
siblings_rejected AS (
  -- No sibling live request for this target survives execution
  -- (#78 P2-1), so a stale request cannot act after re-promotion.
  UPDATE workbench_owner_change_requests r SET status = 'rejected'
  WHERE r.target_id = $2 AND r.id <> $3
    AND r.status IN ('pending', 'countersigned')
    AND EXISTS (SELECT 1 FROM promoted) RETURNING r.id
),
audit AS (
  INSERT INTO workbench_owner_audit
    (id, request_id, actor_id, target_id, action, from_role, to_role, from_status, to_status)
  SELECT $4, $3, $1, t.id, 'promote-executed', t.from_role, 'OWNER', t.from_status, 'Active'
  FROM promoted, target t RETURNING id
),
denial_audit AS (
  INSERT INTO workbench_owner_audit
    (id, request_id, actor_id, target_id, action, from_role, to_role, from_status, to_status)
  SELECT $5, $3, $1, t.id, 'promote-execute-denied',
         t.from_role, 'OWNER', t.from_status, 'Active'
  FROM actor a, target t
  WHERE NOT EXISTS (SELECT 1 FROM promoted) RETURNING id
),
revoked_sessions AS (
  DELETE FROM workbench_sessions
  WHERE user_id IN (SELECT id FROM promoted) RETURNING id
),
invalidated_approval_tokens AS (
  UPDATE workbench_approval_tokens SET used_at = NOW()
  WHERE user_id IN (SELECT id FROM promoted) AND used_at IS NULL
  RETURNING nonce
),
consumed_otps AS (
  UPDATE workbench_login_otps SET consumed_at = NOW()
  WHERE user_id IN (SELECT id FROM promoted) AND consumed_at IS NULL
  RETURNING id
),
invalidated_resets AS (
  UPDATE workbench_password_resets SET used_at = NOW()
  WHERE user_id IN (SELECT id FROM promoted) AND used_at IS NULL
  RETURNING id
)
SELECT
  EXISTS (SELECT 1 FROM actor) AS actor_is_owner,
  t.id AS target_id, t.name AS target_name, t.email AS target_email,
  t.from_role, t.from_status, t.must_change_password,
  (SELECT COUNT(*)::int FROM workbench_users
    WHERE role = 'OWNER' AND status = 'Active')
    + CASE WHEN EXISTS (SELECT 1 FROM promoted) THEN 1 ELSE 0 END AS owner_count,
  EXISTS (SELECT 1 FROM promoted) AS promoted,
  (SELECT COUNT(*)::int FROM revoked_sessions) AS revoked_sessions,
  (SELECT COUNT(*)::int FROM invalidated_approval_tokens) AS invalidated_approval_tokens,
  (SELECT COUNT(*)::int FROM consumed_otps) AS consumed_otps,
  (SELECT COUNT(*)::int FROM invalidated_resets) AS invalidated_resets
FROM (SELECT 1) AS one LEFT JOIN target t ON TRUE`

/**
 * Execute a countersigned, cooled-off demotion to MANAGER. Params:
 * $1 actorId (either Active OWNER), $2 targetId, $3 requestId,
 * $4 auditId, $5 denialAuditId.
 * Second statement after OWNER_GOVERNANCE_LOCK_SQL in the same
 * transaction (see its doc). Never demotes the last owner;
 * rotation + audit are atomic.
 */
export const OWNER_DEMOTION_SQL = `
WITH actor AS (
  SELECT id FROM workbench_users
  WHERE id = $1 AND role = 'OWNER' AND status = 'Active'
    AND must_change_password = FALSE
),
target AS (
  SELECT id, name, email, role AS from_role, status AS from_status,
         must_change_password
  FROM workbench_users WHERE id = $2 FOR UPDATE
),
req AS (
  SELECT r.id FROM workbench_owner_change_requests r
  WHERE r.id = $3 AND r.kind = 'demote' AND r.status = 'countersigned'
    AND r.target_id = $2
    AND r.countersigner_id IS NOT NULL
    AND r.countersigner_id <> r.initiator_id
    -- R581-1146-2: same target-consent seat at execution, so a
    -- directly-seeded third-owner countersign cannot execute.
    AND (r.countersigner_id = r.target_id
         OR r.initiator_id = r.target_id)
    AND r.not_before <= NOW() AND r.expires_at > NOW()
    AND EXISTS (SELECT 1 FROM workbench_users u WHERE u.id = r.initiator_id
      AND u.role = 'OWNER' AND u.status = 'Active' AND u.must_change_password = FALSE)
    AND EXISTS (SELECT 1 FROM workbench_users u WHERE u.id = r.countersigner_id
      AND u.role = 'OWNER' AND u.status = 'Active' AND u.must_change_password = FALSE)
  FOR UPDATE OF r
),
demoted AS (
  UPDATE workbench_users u
  SET role = 'MANAGER', updated_at = NOW()
  FROM target t, actor a, req
  WHERE u.id = t.id AND t.from_status = 'Active' AND t.from_role = 'OWNER'
    AND (SELECT COUNT(*) FROM workbench_users
          WHERE role = 'OWNER' AND status = 'Active') >= 2
  RETURNING u.id
),
req_done AS (
  UPDATE workbench_owner_change_requests r
  SET status = 'executed', executed_at = NOW()
  FROM demoted WHERE r.id = $3 RETURNING r.id
),
siblings_rejected AS (
  UPDATE workbench_owner_change_requests r SET status = 'rejected'
  WHERE r.target_id = $2 AND r.id <> $3
    AND r.status IN ('pending', 'countersigned')
    AND EXISTS (SELECT 1 FROM demoted) RETURNING r.id
),
audit AS (
  INSERT INTO workbench_owner_audit
    (id, request_id, actor_id, target_id, action, from_role, to_role, from_status, to_status)
  SELECT $4, $3, $1, t.id, 'demote-executed', 'OWNER', 'MANAGER', t.from_status, 'Active'
  FROM demoted, target t RETURNING id
),
denial_audit AS (
  INSERT INTO workbench_owner_audit
    (id, request_id, actor_id, target_id, action, from_role, to_role, from_status, to_status)
  SELECT $5, $3, $1, t.id, 'demote-execute-denied',
         'OWNER', 'MANAGER', t.from_status, 'Active'
  FROM actor a, target t
  WHERE NOT EXISTS (SELECT 1 FROM demoted) RETURNING id
),
revoked_sessions AS (
  DELETE FROM workbench_sessions
  WHERE user_id IN (SELECT id FROM demoted) RETURNING id
),
invalidated_approval_tokens AS (
  UPDATE workbench_approval_tokens SET used_at = NOW()
  WHERE user_id IN (SELECT id FROM demoted) AND used_at IS NULL RETURNING nonce
),
consumed_otps AS (
  UPDATE workbench_login_otps SET consumed_at = NOW()
  WHERE user_id IN (SELECT id FROM demoted) AND consumed_at IS NULL RETURNING id
),
invalidated_resets AS (
  UPDATE workbench_password_resets SET used_at = NOW()
  WHERE user_id IN (SELECT id FROM demoted) AND used_at IS NULL RETURNING id
)
SELECT
  EXISTS (SELECT 1 FROM actor) AS actor_is_owner,
  t.id AS target_id, t.name AS target_name, t.email AS target_email,
  t.from_role, t.from_status, t.must_change_password,
  (SELECT COUNT(*)::int FROM workbench_users
    WHERE role = 'OWNER' AND status = 'Active')
    - CASE WHEN EXISTS (SELECT 1 FROM demoted) THEN 1 ELSE 0 END AS owner_count,
  EXISTS (SELECT 1 FROM demoted) AS demoted,
  (SELECT COUNT(*)::int FROM revoked_sessions) AS revoked_sessions,
  (SELECT COUNT(*)::int FROM invalidated_approval_tokens) AS invalidated_approval_tokens,
  (SELECT COUNT(*)::int FROM consumed_otps) AS consumed_otps,
  (SELECT COUNT(*)::int FROM invalidated_resets) AS invalidated_resets
FROM (SELECT 1) AS one LEFT JOIN target t ON TRUE`

/** OWNER-only audit read with keyset cursor (no silent LIMIT
 * truncation: caller fetches limit+1 and returns nextCursor).
 * Params: $1 actorId, $2 limit, $3 cursorCreatedAt (nullable),
 * $4 cursorId (nullable). */
export const OWNER_AUDIT_QUERY_SQL = `
SELECT a.id, a.request_id, a.actor_id, a.target_id, a.action,
       a.from_role, a.to_role, a.from_status, a.to_status, a.created_at
FROM workbench_owner_audit a
WHERE EXISTS (SELECT 1 FROM workbench_users u
  WHERE u.id = $1 AND u.role = 'OWNER' AND u.status = 'Active'
    AND u.must_change_password = FALSE)
  AND ($3::timestamptz IS NULL
       OR (a.created_at, a.id) < ($3::timestamptz, $4::text))
ORDER BY a.created_at DESC, a.id DESC
LIMIT $2`

/** Durable notification outbox (migrations 0005+0006+0007+0008). Non-secret
 * mail only (owner-change, approval-request, acceptance,
 * rejection): OTP/reset/secret mail is never queued at rest. The
 * row is written before the send attempt (with a five-minute
 * initial lease so a retry worker cannot race the first send) and
 * marked sent/failed after, so a crash or provider failure leaves
 * a durable, retryable record instead of a lost notification.
 * Retry claims are fenced by claim_token and do NOT burn an
 * attempt; only a fenced finalize counts one, schedules
 * exponential backoff, and dead-letters at the attempt cap.
 * Params: id,kind,recipient,subject,body,eventId (nullable;
 * owner-change rows carry the shared event identity, R551J-2). */
export const NOTIFICATION_OUTBOX_KINDS = [
  "approval-request", "acceptance", "rejection", "owner-change",
] as const
export type NotificationOutboxKind = (typeof NOTIFICATION_OUTBOX_KINDS)[number]
export function isNotificationOutboxKind(v: unknown): v is NotificationOutboxKind {
  return typeof v === "string" &&
    (NOTIFICATION_OUTBOX_KINDS as readonly string[]).includes(v)
}
/** Recipient accounting (R551J-3): malformed/control-bearing rows
 * are counted separately from duplicate/case-variant dedupe, so
 * callers flag incomplete only for genuinely dropped addresses. */
export function classifyRecipients(emails: readonly unknown[]):
  { recipients: string[]; malformed: number; duplicates: number } {
  const seen = new Set<string>()
  const recipients: string[] = []
  let malformed = 0
  let duplicates = 0
  // R560M-2: bounded scan -- a hostile/huge recipient list
  // cannot force unbounded work; excess counts malformed so
  // callers flag incomplete instead of silently truncating.
  const list = Array.isArray(emails) ? emails : []
  if (!Array.isArray(emails)) malformed += 1
  if (list.length > 1000) malformed += list.length - 1000
  for (const raw of list.slice(0, 1000)) {
    if (typeof raw !== "string") { malformed += 1; continue }
    const email = raw.trim()
    if (!/^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+$/.test(email)) {
      malformed += 1; continue
    }
    const key = email.toLowerCase()
    if (seen.has(key)) { duplicates += 1; continue }
    seen.add(key)
    recipients.push(email)
  }
  return { recipients, malformed, duplicates }
}
/** Case-insensitive recipient dedup; malformed/control-bearing
 * addresses are dropped rather than emailed. */
export function dedupeRecipients(emails: readonly unknown[]): string[] {
  return classifyRecipients(emails).recipients
}
export const NOTIFICATION_OUTBOX_MAX_ATTEMPTS = 5
export const NOTIFICATION_OUTBOX_INSERT_SQL = `
INSERT INTO workbench_notification_outbox
  (id, kind, recipient, subject, body, event_id, next_attempt_at)
VALUES ($1, $2, $3, $4, $5, $6, NOW() + interval '5 minutes')
ON CONFLICT (id) DO NOTHING RETURNING id`
/** WB103 deterministic outbox row identity for one event+recipient:
 * a late-landing insert after a deadline/reconcile and any later
 * recovery re-send collide on the primary key instead of creating
 * a duplicate row/mail. Case-insensitive on the recipient. */
export function outboxRowIdForEventRecipient(
  eventId: string, recipient: string,
): string {
  return `${eventId}:${recipient.trim().toLowerCase()}`
}
/** WB104 central provider idempotency-key derivation from the
 * durable outbox row id. The row id may contain ':'/'@'/'.' and
 * exceed the provider key limit, so neither the raw id nor a
 * lossy character replacement is usable: a stable SHA-256 digest
 * is bounded (74 chars), matches ^[A-Za-z0-9_-]{1,128}$ and is
 * collision-resistant. Initial send and retry worker MUST both
 * derive through here so an ambiguous first outcome dedupes. */
export function providerIdempotencyKeyForOutboxRow(rowId: string): string {
  return `wb-outbox-${createHash("sha256").update(rowId, "utf8").digest("hex")}`
}
/** WB103/WB107/WB108 reset fallback kill, scoped to the failed
 * reset's issuance boundary: only FORGOT_PASSWORD resets issued
 * no later than the failed one are killed, plus the failed row
 * itself -- a concurrently minted, mailed newer token is never
 * revoked. WB108 (GPT 8305361980 P2): ordering is the durable
 * issuance_seq identity (migration 0009), never timestamps, so
 * an older sibling with identical created_at AND expires_at is
 * killed and a newer identical sibling preserved. Pre-0009
 * unused resets were invalidated by the migration itself, so no
 * live row lacks a trustworthy order. Params: userId,failedResetId. */
export const RESET_KILL_FALLBACK_SQL = `
WITH boundary AS (
  SELECT issuance_seq FROM workbench_password_resets
  WHERE id = $2
)
UPDATE workbench_password_resets r SET used_at = NOW()
FROM boundary b
WHERE r.user_id = $1 AND r.purpose = 'FORGOT_PASSWORD'
  AND r.used_at IS NULL
  AND r.issuance_seq <= b.issuance_seq
RETURNING r.id`
/** WB107 existing deterministic outbox row (Astra #103 blocker 3):
 * a conflict on insert must not blanket-report sent:false. The
 * existing row's status governs: sent = already delivered
 * (complete, no duplicate); pending/failed under the attempt cap
 * = in-flight (retry worker governs, obligation incomplete);
 * dead / failed at cap = resurrect exactly once (fenced) and
 * resend under the SAME provider idempotency key, so recovery
 * neither duplicates nor stalls forever on a dead row; anything
 * malformed or identity-mismatched = unknown, never claimed sent.
 * Params: id. */
export const NOTIFICATION_OUTBOX_EXISTING_SQL = `
SELECT status, attempts, kind, recipient, event_id
FROM workbench_notification_outbox WHERE id = $1`
/** Fenced dead-letter resurrection: only the first caller wins;
 * sent/pending/failed-under-cap rows are never touched. The
 * resurrected row is pending/unclaimed with a fresh attempt
 * budget and a five-minute lease, so a crash before the resend
 * leaves it retryable instead of lost. Params: id. */
export const NOTIFICATION_OUTBOX_RESURRECT_DEAD_SQL = `
UPDATE workbench_notification_outbox
SET status = 'pending', attempts = 0, claim_token = NULL,
    last_reason = 'resurrected-after-dead-letter',
    next_attempt_at = NOW() + interval '5 minutes'
WHERE id = $1
  AND (status = 'dead'
       OR (status = 'failed' AND attempts >= ${NOTIFICATION_OUTBOX_MAX_ATTEMPTS}))
RETURNING id`
export async function resolveExistingOutboxRowFlow(deps: {
  expected: { kind: string; recipient: string; eventId: string | null }
  readExisting: () => Promise<readonly unknown[]>
  resurrectDead: () => Promise<boolean>
}): Promise<{ action: "sent" | "inflight" | "resend" | "unknown";
              reason: string }> {
  const unknown = { action: "unknown" as const,
    reason: "outbox-row-exists-unknown" }
  let rows: readonly unknown[]
  try { rows = await deps.readExisting() } catch { return unknown }
  if (!Array.isArray(rows) || rows.length !== 1) return unknown
  const row = rows[0] as { status?: unknown; attempts?: unknown;
    kind?: unknown; recipient?: unknown; event_id?: unknown } | null
  if (!row || typeof row !== "object") return unknown
  if (row.kind !== deps.expected.kind
      || typeof row.recipient !== "string"
      || row.recipient.trim().toLowerCase()
        !== deps.expected.recipient.trim().toLowerCase()
      || (row.event_id ?? null) !== deps.expected.eventId)
    return unknown
  if (typeof row.attempts !== "number" || !Number.isInteger(row.attempts)
      || row.attempts < 0)
    return unknown
  if (row.status === "sent")
    return { action: "sent", reason: "outbox-row-exists-sent" }
  if ((row.status === "pending" || row.status === "failed")
      && row.attempts < NOTIFICATION_OUTBOX_MAX_ATTEMPTS)
    return { action: "inflight", reason: "outbox-row-exists-inflight" }
  if (row.status === "dead"
      || (row.status === "failed"
          && row.attempts >= NOTIFICATION_OUTBOX_MAX_ATTEMPTS)) {
    let won = false
    try { won = await deps.resurrectDead() === true } catch { won = false }
    // Losing the fenced resurrection means a concurrent caller now
    // owns the resend: in-flight, not a duplicate send here.
    return won
      ? { action: "resend", reason: "outbox-row-resurrected" }
      : { action: "inflight", reason: "outbox-row-exists-inflight" }
  }
  return unknown
}
/** WB109 production-path orchestration for one outbox row, shared
 * by the initial send and the retry worker so the provider
 * idempotency key is derived centrally from the durable row id in
 * exactly one place per path and can never drift between them
 * (Astra #104 residual: fuller initial+retry behavioural proof).
 * The send dep receives the derived key; it must forward it as the
 * provider Idempotency-Key unchanged. */
export type OutboxSendResult = { sent: boolean; reason?: string }
export async function sendViaOutboxFlow(deps: {
  id: string; kind: string; recipient: string; boundEventId: string | null
  insert: () => Promise<readonly unknown[]>
  readExisting: () => Promise<readonly unknown[]>
  resurrectDead: () => Promise<boolean>
  send: (idempotencyKey: string) => Promise<OutboxSendResult>
  mark: (status: "sent" | "failed", reason: string | null) =>
    Promise<readonly unknown[]>
  onUnknown?: (reason: string) => void
  onMarkFenced?: () => void
}): Promise<OutboxSendResult> {
  const inserted = await deps.insert()
  if (!Array.isArray(inserted) || inserted.length === 0) {
    const existing = await resolveExistingOutboxRowFlow({
      expected: { kind: deps.kind, recipient: deps.recipient,
        eventId: deps.boundEventId },
      readExisting: deps.readExisting,
      resurrectDead: deps.resurrectDead,
    })
    if (existing.action === "sent")
      return { sent: true, reason: existing.reason }
    if (existing.action !== "resend") {
      if (existing.action === "unknown") deps.onUnknown?.(existing.reason)
      return { sent: false, reason: existing.reason }
    }
  }
  const result = await deps.send(providerIdempotencyKeyForOutboxRow(deps.id))
  const marked = await deps.mark(result.sent ? "sent" : "failed",
    result.reason ?? null)
  if (!Array.isArray(marked) || marked.length === 0) deps.onMarkFenced?.()
  return result
}
/** WB109 retry-worker single-row orchestration: same central key
 * derivation as the initial send, fenced finalize by claim token. */
export async function retryOutboxRowFlow(deps: {
  id: string
  send: (idempotencyKey: string) => Promise<OutboxSendResult>
  finalize: (status: "sent" | "failed", reason: string | null) =>
    Promise<readonly unknown[]>
  onFinalizeFenced?: () => void
}): Promise<{ result: OutboxSendResult; finalized: readonly unknown[] }> {
  const result = await deps.send(providerIdempotencyKeyForOutboxRow(deps.id))
  const finalized = await deps.finalize(result.sent ? "sent" : "failed",
    result.reason ?? null)
  if (!Array.isArray(finalized) || finalized.length === 0)
    deps.onFinalizeFenced?.()
  return { result, finalized: Array.isArray(finalized) ? finalized : [] }
}
/** Initial-send mark, fenced to the still-pending unclaimed row so
 * a late/duplicate mark cannot recount or resurrect a finalized
 * row. Params: id,status ('sent'|'failed'),reason (nullable). */
export const NOTIFICATION_OUTBOX_MARK_SQL = `
UPDATE workbench_notification_outbox
SET status = CASE WHEN $2 = 'failed'
       AND attempts + 1 >= ${NOTIFICATION_OUTBOX_MAX_ATTEMPTS} THEN 'dead' ELSE $2 END,
    attempts = attempts + 1, last_reason = $3,
    sent_at = CASE WHEN $2 = 'sent' THEN NOW() ELSE sent_at END,
    next_attempt_at = CASE WHEN $2 = 'failed'
      THEN NOW() + make_interval(secs =>
        LEAST(3600, 60 * (2 ^ LEAST(attempts, 6))::int))
      ELSE NOW() END,
    claim_token = NULL, claimed_at = NULL, updated_at = NOW()
WHERE id = $1 AND status = 'pending' AND claim_token IS NULL
RETURNING id, status`
/** Retry claim (#82 successor): lease due pending/failed rows
 * under the attempt cap to exactly one worker via claim_token
 * (five-minute lease; an expired lease may be reclaimed).
 * Claiming does not increment attempts. Owner-change mail claims
 * first so signup mail cannot starve governance notices.
 * SKIP LOCKED keeps concurrent workers off each other's rows.
 * Params: $1 limit, $2 claimToken. */
export const NOTIFICATION_OUTBOX_CLAIM_SQL = `
UPDATE workbench_notification_outbox o
SET claim_token = $2, claimed_at = NOW(), updated_at = NOW()
WHERE o.id IN (
  SELECT id FROM workbench_notification_outbox
  WHERE status IN ('pending', 'failed')
    AND attempts < ${NOTIFICATION_OUTBOX_MAX_ATTEMPTS}
    AND next_attempt_at <= NOW()
    AND (claim_token IS NULL OR claimed_at <= NOW() - interval '5 minutes')
  ORDER BY CASE kind WHEN 'owner-change' THEN 0
                      WHEN 'approval-request' THEN 1
                      WHEN 'acceptance' THEN 2
                      WHEN 'rejection' THEN 3 ELSE 4 END,
           created_at ASC LIMIT $1
  FOR UPDATE SKIP LOCKED)
RETURNING o.id, o.kind, o.recipient, o.subject, o.body, o.attempts, o.claim_token, o.created_at, o.event_id`
/** Finalize a claimed retry, fenced by claim token: a stale worker
 * whose lease expired cannot overwrite the new owner's outcome.
 * Counts exactly one attempt, backs off, dead-letters at the cap
 * or when status 'dead' is passed (unknown kind).
 * Params: id,claimToken,status ('sent'|'failed'|'dead'),reason. */
export const NOTIFICATION_OUTBOX_FINALIZE_SQL = `
UPDATE workbench_notification_outbox
SET status = CASE WHEN $3 = 'failed'
       AND attempts + 1 >= ${NOTIFICATION_OUTBOX_MAX_ATTEMPTS} THEN 'dead' ELSE $3 END,
    attempts = attempts + 1, last_reason = $4,
    sent_at = CASE WHEN $3 = 'sent' THEN NOW() ELSE sent_at END,
    next_attempt_at = CASE WHEN $3 = 'failed'
      THEN NOW() + make_interval(secs =>
        LEAST(3600, 60 * (2 ^ LEAST(attempts, 6))::int))
      ELSE NOW() END,
    claim_token = NULL, claimed_at = NULL, updated_at = NOW()
WHERE id = $1 AND claim_token = $2 AND status IN ('pending', 'failed')
RETURNING id, status`

export type OwnerChangeInitiateRow = {
  actor_is_owner: boolean
  target_id: string | null
  target_name: string | null
  target_email: string | null
  from_role: string | null
  from_status: string | null
  must_change_password: boolean | null
  owner_count: number
  initiated: boolean
  not_before: string | null
  expires_at: string | null
}

/** Q1 guarded completions: snapshot role must still match at
 * completion, under FOR SHARE conflicting with promotion FOR UPDATE.
 * Promotion-first => no row (abort); completion-first => promotion
 * then revokes the artefact. Params: sessionId,userId,tokenHash,expiresAt,role. */
export const SESSION_ISSUE_SQL = `
INSERT INTO workbench_sessions (id, user_id, token_hash, expires_at)
SELECT $1, u.id, $3, $4 FROM workbench_users u
WHERE u.id = $2 AND u.role = $5 AND u.status = 'Active'
  AND u.must_change_password = FALSE
FOR SHARE OF u
RETURNING id`

/** Params: passwordHash,userId,mustChangePassword,role,resetId,purpose.
 *  Q1f: token claim, guarded password update and session/OTP/reset
 *  cleanup are ONE statement. The guard row is locked FOR UPDATE
 *  (conflicting with promotion), the claim is gated on that guard,
 *  and the update is gated on the claim, so a stale completion
 *  (promotion/state flip first), a wrong-purpose token or a replay
 *  consumes nothing and deletes no fresh artefacts; there is no
 *  separate claim statement that could burn the token before a
 *  failing completion. */
export const PASSWORD_RESET_COMPLETION_SQL = `
WITH guard AS (
  SELECT id FROM workbench_users
  WHERE id = $2 AND status = 'Active'
    AND must_change_password = $3 AND role = $4
  FOR UPDATE
),
claimed AS (
  UPDATE workbench_password_resets SET used_at = NOW()
  WHERE id = $5 AND purpose = $6 AND used_at IS NULL
    AND expires_at > NOW()
    AND user_id IN (SELECT id FROM guard)
  RETURNING id
),
updated AS (
  UPDATE workbench_users
  SET password_hash = $1, must_change_password = FALSE, updated_at = NOW()
  WHERE id IN (SELECT id FROM guard)
    AND EXISTS (SELECT 1 FROM claimed)
  RETURNING id
),
deleted_sessions AS (
  DELETE FROM workbench_sessions
  WHERE user_id IN (SELECT id FROM updated) RETURNING id
),
consumed_otps AS (
  UPDATE workbench_login_otps SET consumed_at = NOW()
  WHERE user_id IN (SELECT id FROM updated) AND consumed_at IS NULL
  RETURNING id
),
invalidated_resets AS (
  -- GPT P2 (#76): exclude the claimed row $5 -- claimed already
  -- updates it, and PostgreSQL does not support two data-modifying
  -- CTEs targeting the same row in one statement.
  UPDATE workbench_password_resets SET used_at = NOW()
  WHERE user_id IN (SELECT id FROM updated) AND used_at IS NULL
    AND id <> $5
  RETURNING id
)
SELECT id FROM updated`

export type OwnerPromotionRow = {
  actor_is_owner: boolean
  owner_count?: number
  target_id: string | null
  target_name: string | null
  target_email: string | null
  from_role: string | null
  from_status: string | null
  must_change_password: boolean | null
  promoted: boolean
  revoked_sessions: number
  invalidated_approval_tokens: number
  consumed_otps: number
  invalidated_resets: number
}

/** Map the executed statement's row back to the pure decision, so the
 *  server and the tests classify outcomes identically. */
export function ownerPromotionOutcome(
  actorId: string,
  row: OwnerPromotionRow,
): OwnerPromotionDecision {
  if (!row.actor_is_owner) return { kind: "denied", reason: "actor-not-owner" }
  if (row.promoted)
    return { kind: "promote", fromRole: row.from_role ?? "", fromStatus: row.from_status ?? "" }
  return ownerPromotionDecision(
    { id: actorId, role: "OWNER", status: "Active" },
    row.target_id
      ? {
          id: row.target_id,
          role: row.from_role ?? "",
          status: row.from_status ?? "",
          mustChangePassword: row.must_change_password === true,
        }
      : null,
    typeof row.owner_count === "number" ? row.owner_count : 1,
  )
}

/**
 * Q1c-Q1f promotion-race residuals: artefact minting, stale
 * invalidation and reset cleanup are single guarded statements, not
 * read-then-write sequences. Each mint re-checks the snapshot
 * role/status/must-change under FOR SHARE (conflicting with
 * promotion's FOR UPDATE) and folds prior-artefact invalidation into
 * the same statement gated on that guard, so:
 * - Q1c: beginLogin / requestPasswordReset / forced-reset / signup
 *   minting after a promotion commits matches no guard row, mints
 *   nothing and invalidates nothing (promotion-first aborts);
 *   mint-first artefacts are revoked by the promotion statement.
 * - Q1d: bearer approval tokens are retired (#77); no approval
 *   token is minted at all, so no partial pair or 7-day bearer
 *   authority can exist. Legacy rows are invalidated on decision
 *   and on owner rotation.
 * - Q1e: a stale flow cannot clobber fresh post-promotion artefacts,
 *   because its invalidation is gated on the same stale snapshot.
 * - Q1f: password-reset token claim, guarded completion and
 *   cleanup (sessions/OTPs/resets) are one statement, so a stale
 *   completion deletes nothing and consumes no token; there is no
 *   separate claim and no unconditional by-user_id cleanup; the
 *   claimed row is excluded from cleanup (GPT P2, #76) so no row
 *   is modified by two data-modifying CTEs in one statement.
 * Q2 Option C (equal owners) is implemented by the governance
 * statements above; GPT ratification G-Q2-1..9 still owed.
 */

/** Params: id,userId,challengeHash,codeHash,expiresAt,snapshotRole,snapshotPasswordHash. */
export const LOGIN_OTP_MINT_SQL = `
WITH guard AS (
  SELECT id FROM workbench_users
  WHERE id = $2 AND role = $6 AND status = 'Active' AND password_hash = $7
  FOR SHARE
),
invalidated AS (
  UPDATE workbench_login_otps SET consumed_at = NOW()
  WHERE user_id IN (SELECT id FROM guard)
    AND purpose = 'LOGIN' AND consumed_at IS NULL
  RETURNING id
)
INSERT INTO workbench_login_otps (id, user_id, challenge_hash, code_hash, purpose, expires_at)
SELECT $1, guard.id, $3, $4, 'LOGIN', $5 FROM guard
RETURNING id`

/** Params: id,userId,challengeHash,codeHash,expiresAt. */
export const SIGNUP_OTP_MINT_SQL = `
WITH guard AS (
  SELECT id FROM workbench_users
  WHERE id = $2 AND status = 'Unverified'
  FOR SHARE
),
invalidated AS (
  UPDATE workbench_login_otps SET consumed_at = NOW()
  WHERE user_id IN (SELECT id FROM guard)
    AND purpose = 'SIGNUP_VERIFY' AND consumed_at IS NULL
  RETURNING id
)
INSERT INTO workbench_login_otps (id, user_id, challenge_hash, code_hash, purpose, expires_at)
SELECT $1, guard.id, $3, $4, 'SIGNUP_VERIFY', $5 FROM guard
RETURNING id`

/** Params: id,userId,tokenHash,expiresAt,snapshotRole,snapshotPasswordHash. */
export const FORGOT_RESET_MINT_SQL = `
WITH guard AS (
  SELECT id FROM workbench_users
  WHERE id = $2 AND role = $5 AND status = 'Active'
    AND must_change_password = FALSE AND password_hash = $6
  FOR SHARE
),
invalidated AS (
  UPDATE workbench_password_resets SET used_at = NOW()
  WHERE user_id IN (SELECT id FROM guard)
    AND purpose = 'FORGOT_PASSWORD' AND used_at IS NULL
  RETURNING id
)
INSERT INTO workbench_password_resets (id, user_id, token_hash, purpose, expires_at)
SELECT $1, guard.id, $3, 'FORGOT_PASSWORD', $4 FROM guard
RETURNING id`

/** Params: id,userId,tokenHash,expiresAt,snapshotRole. */
export const FORCED_RESET_MINT_SQL = `
WITH guard AS (
  SELECT id FROM workbench_users
  WHERE id = $2 AND role = $5 AND status = 'Active'
    AND must_change_password = TRUE
  FOR SHARE
),
invalidated AS (
  UPDATE workbench_password_resets SET used_at = NOW()
  WHERE user_id IN (SELECT id FROM guard)
    AND purpose = 'FORCED_FIRST_LOGIN' AND used_at IS NULL
  RETURNING id
)
INSERT INTO workbench_password_resets (id, user_id, token_hash, purpose, expires_at)
SELECT $1, guard.id, $3, 'FORCED_FIRST_LOGIN', $4 FROM guard
RETURNING id`

/** Params: userId,newStatus,actorId,auditId. Decision + legacy
 * approval-token invalidation + actor-named append-only audit in
 * one statement gated on the Pending transition and on the actor
 * being an Active OWNER (either owner, identical authority; step-up
 * password is verified by the caller immediately before). A denied
 * decision by an owner (already decided, Pending OWNER approve) is
 * audited as signup-decision-denied in the same statement; a
 * non-owner actor decides and audits nothing. A Pending OWNER row
 * can be rejected but never approved into an Active owner here:
 * owner activation is governance/bootstrap only, so the queue
 * cannot bypass cap-2, cooling-off or countersign. */
export const DECISION_APPLY_SQL = `
WITH actor AS (
  SELECT id FROM workbench_users
  WHERE id = $3 AND role = 'OWNER' AND status = 'Active'
    AND must_change_password = FALSE
),
decided AS (
  UPDATE workbench_users SET status = $2, updated_at = NOW()
  WHERE id = $1 AND status = 'Pending'
    AND (role <> 'OWNER' OR $2 <> 'Active')
    AND EXISTS (SELECT 1 FROM actor)
  RETURNING id, email, name, role
),
invalidated AS (
  UPDATE workbench_approval_tokens SET used_at = NOW()
  WHERE user_id IN (SELECT id FROM decided) AND used_at IS NULL
  RETURNING nonce
),
audit AS (
  INSERT INTO workbench_owner_audit
    (id, request_id, actor_id, target_id, action, from_role, to_role, from_status, to_status)
  SELECT $4, NULL, $3, $1,
         CASE WHEN EXISTS (SELECT 1 FROM decided)
              THEN CASE WHEN $2 = 'Active' THEN 'signup-approved'
                        ELSE 'signup-rejected' END
              ELSE 'signup-decision-denied' END,
         (SELECT role FROM decided), (SELECT role FROM decided),
         'Pending', $2
  FROM actor RETURNING id
)
SELECT email, name FROM decided`
