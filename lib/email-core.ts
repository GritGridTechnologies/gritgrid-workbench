/**
 * Email via Resend HTTP API, server-side only (Vercel app), configured by env:
 *   RESEND_API_KEY, WORKBENCH_EMAIL_FROM (sender on the verified gritgrid.in
 *   domain in Resend), WORKBENCH_BASE_URL. Approval notification
 *   recipients are the Active OWNER rows in the DB (both owners,
 *   equal authority); there is no singular env owner mailbox.
 * Credentials never live in GitHub/Render/code. If unconfigured we fail
 * closed: structured log, sent:false, never fake-send.
 *
 * Failure semantics (M5): one bounded retry on provider 5xx/network error.
 * Every attempt has a hard timeout (default 10s) so a hung provider
 * cannot hang a governance action or outbox worker; outbox mail
 * carries a stable Idempotency-Key (providerIdempotencyKeyForOutboxRow:
 * a bounded SHA-256 digest of the durable outbox row id, never the
 * raw row id) across
 * retries so a delivered-but-unacknowledged send is not duplicated.
 * Secret-bearing mail (OTP, reset links) is deliberately NOT queued in a
 * DB outbox (that would store live secrets at rest); non-secret mail goes
 * through the durable outbox in lib/auth-server.ts. Failures are surfaced to
 * the caller and logged as structured events with kind/reason only — never
 * the API key, OTP, token, recipient, or body.
 */
import { parseWorkbenchBaseUrl } from "./base-url.ts"

export type EmailKind =
  | "approval-request"
  | "acceptance"
  | "rejection"
  | "otp"
  | "login-notification"
  | "password-reset"
  | "signup-otp"
  | "owner-change"

export type EmailResult = { sent: boolean; reason?: string }

export function emailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY?.trim() && process.env.WORKBENCH_EMAIL_FROM?.trim())
}

function logEmailFailure(kind: EmailKind, reason: string) {
  console.error(JSON.stringify({ event: "workbench-email-failed", kind, reason }))
}

export type SendDeps = {
  fetchFn?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  /** Hard per-attempt timeout; a hung provider fails, never hangs. */
  timeoutMs?: number
  /** Stable provider idempotency key (bounded digest of the outbox
   * row id, derived centrally in lib/auth-flow.ts); same key on
   * the bounded retry so an unacknowledged delivery dedupes. */
  idempotencyKey?: string
  /** WB103 external cancellation: aborting stops the in-flight
   * provider fetch and prevents any retry attempt. */
  signal?: AbortSignal
}
export const EMAIL_SEND_TIMEOUT_MS = 10_000

export async function sendEmail(
  kind: EmailKind,
  to: string,
  subject: string,
  text: string,
  deps: SendDeps = {},
): Promise<EmailResult> {
  const apiKey = process.env.RESEND_API_KEY?.trim()
  const from = process.env.WORKBENCH_EMAIL_FROM?.trim()
  if (!apiKey || !from) {
    logEmailFailure(kind, "email-not-configured")
    return { sent: false, reason: "email-not-configured" }
  }
  // R571W-3: validate injected deps -- hostile timeout/sleep/
  // fetch seams fail closed (sent:false), never throw or hang.
  const fetchFn = deps.fetchFn ?? fetch
  if (typeof fetchFn !== "function") {
    logEmailFailure(kind, "email-deps-invalid")
    return { sent: false, reason: "email-deps-invalid" }
  }
  const rawSleep = typeof deps.sleep === "function" ? deps.sleep
    : (ms: number) => new Promise((r) => setTimeout(r, ms))
  const sleep = async (ms: number) => { try { await rawSleep(ms) } catch { /* best-effort */ } }
  const timeoutMs = typeof deps.timeoutMs === "number" &&
    Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
    ? Math.min(deps.timeoutMs, 60_000) : EMAIL_SEND_TIMEOUT_MS
  const idempotencyKey = deps.idempotencyKey &&
    /^[A-Za-z0-9_-]{1,128}$/.test(deps.idempotencyKey) ? deps.idempotencyKey : null
  let lastReason = "provider-unreachable"
  for (let attempt = 0; attempt < 2; attempt++) {
    if (deps.signal?.aborted) { lastReason = "provider-aborted"; break }
    if (attempt > 0) await sleep(500)
    if (deps.signal?.aborted) { lastReason = "provider-aborted"; break }
    const controller = new AbortController()
    const onExternalAbort = () => controller.abort()
    deps.signal?.addEventListener("abort", onExternalAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchFn("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json",
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        },
        body: JSON.stringify({ from, to: [to], subject, text }),
        signal: controller.signal,
      })
      if (response.ok) return { sent: true }
      lastReason = `provider-${response.status}`
      if (response.status < 500) break // 4xx will not succeed on retry
    } catch (error) {
      lastReason = error instanceof Error && error.name === "AbortError"
        ? "provider-timeout" : "provider-unreachable"
    } finally {
      clearTimeout(timer)
      deps.signal?.removeEventListener("abort", onExternalAbort)
    }
    if (deps.signal?.aborted) { lastReason = "provider-aborted"; break }
  }
  logEmailFailure(kind, lastReason)
  return { sent: false, reason: lastReason }
}

/**
 * Validated public origin for emailed links, or null. Shared
 * validator with middleware (lib/base-url.ts): no silent default,
 * so a misconfigured WORKBENCH_BASE_URL can never mint reset or
 * approval token links on a wrong host.
 */
export function tryBaseUrl(): string | null {
  return parseWorkbenchBaseUrl(process.env.WORKBENCH_BASE_URL, process.env.NODE_ENV)
}

export function baseUrl(): string {
  const origin = tryBaseUrl()
  if (!origin) {
    throw new Error("WORKBENCH_BASE_URL is not configured or is invalid")
  }
  return origin
}

/** Message builders (pure; unit-tested with mocked fetch). */
export const emailMessages = {
  approvalRequest(name: string, email: string, links: string) {
    return {
      subject: "Workbench sign-up approval request",
      text: `${name} (${email}) requested a GritGrid Workbench account.\n\n${links}`,
    }
  },
  acceptance(name: string) {
    // No token in this mail: if the base URL is misconfigured, omit
    // the link rather than send a wrong-host one or fail a decision
    // that has already been recorded.
    const origin = tryBaseUrl()
    const where = origin ? `Sign in at ${origin}/login` : "Sign in to the Workbench"
    return {
      subject: "Your GritGrid Workbench account is approved",
      text: `Hi ${name}, the owner approved your account. ${where} with the email and password you registered; a one-time code will be emailed at each sign-in.`,
    }
  },
  rejection(name: string) {
    return {
      subject: "Your GritGrid Workbench request",
      text: `Hi ${name}, your Workbench account request was not approved. Contact the owner if you believe this is a mistake.`,
    }
  },
  otp(code: string) {
    return {
      subject: "Your GritGrid Workbench sign-in code",
      text: `Your one-time sign-in code is ${code}. It expires in 10 minutes. If you did not try to sign in, ignore this email and tell the owner.`,
    }
  },
  signupOtp(code: string) {
    return {
      subject: "Verify your GritGrid Workbench email",
      text: `Your one-time email verification code is ${code}. It expires in 10 minutes. After verification your account stays pending owner approval; you cannot access the dashboard until approved. If you did not sign up, ignore this email.`,
    }
  },
  passwordReset(link: string) {
    return {
      subject: "Reset your GritGrid Workbench password",
      text: `Use this single-use link within 15 minutes to set a new Workbench password:\n\n${link}\n\nIf you did not request this, ignore this email; your password is unchanged.`,
    }
  },
  loginNotification(atIso: string) {
    return {
      subject: "GritGrid Workbench sign-in",
      text: `You signed in to the GritGrid Workbench at ${atIso}. If this was not you, tell the owner immediately.`,
    }
  },
}
