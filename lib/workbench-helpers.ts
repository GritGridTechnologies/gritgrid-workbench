/**
 * Pure, dependency-free helpers shared by the Workbench UI, the AI proxy
 * route, and node:test unit tests. No secrets or environment values here.
 */

export type WorkbenchRole = "OWNER" | "MANAGER" | "EMPLOYEE"

/** Only same-origin absolute paths are safe post-login destinations. */
export function safeNextPath(value: string | null | undefined): string {
  if (!value) return "/"
  const candidate = value.trim()
  if (!candidate.startsWith("/") || candidate.startsWith("//")) return "/"
  if (candidate.includes("\\") || /[\u0000-\u001f\u007f]/.test(candidate)) return "/"
  // Reject scheme-like or authority-like values smuggled after the slash.
  if (/^\/[^/]*:/.test(candidate)) return "/"
  return candidate
}

/** Roles allowed to perform ordinary authenticated mutations via the proxy. */
export function canMutate(role: WorkbenchRole | null | undefined): boolean {
  return role === "OWNER" || role === "MANAGER"
}

/** B3 owner decision: approval decisions are OWNER-only. */
export function canDecideApproval(role: WorkbenchRole | null | undefined): boolean {
  return role === "OWNER"
}

/**
 * Merge the pending/approved/rejected approval lists (GPT 8277730559
 * residual). The three lists are fetched concurrently, so one approval
 * can appear in two of them (decided between the calls) or twice in one
 * list; rendering both copies duplicates keys/counts and can show a
 * decided approval as still actionable. Dedupe by id: a terminal
 * (non-pending) record wins over a pending copy of the same id, and the
 * first copy wins otherwise. Order is first-appearance order.
 */
export function mergeApprovalLists<T extends { id: number; status: string }>(
  lists: readonly (readonly T[])[],
): T[] {
  const byId = new Map<number, T>()
  for (const list of lists) {
    for (const approval of list) {
      const existing = byId.get(approval.id)
      if (!existing) {
        byId.set(approval.id, approval)
      } else if (existing.status === "pending" && approval.status !== "pending") {
        byId.set(approval.id, approval)
      }
    }
  }
  return [...byId.values()]
}

const APPROVAL_DECISION_PATH = /^approvals\/\d+\/(?:approve|reject)$/

/**
 * True only for the exact approval-decision routes. Near matches (extra
 * segments, trailing slash, encoded separators, other methods) must never
 * select the privileged approver credential.
 */
export function isApprovalDecisionRequest(method: string, path: string): boolean {
  return method.toUpperCase() === "POST" && APPROVAL_DECISION_PATH.test(path)
}

export type BackendTokenKind = "general" | "approver" | "none"

export function selectBackendTokenKind(method: string, path: string): BackendTokenKind {
  if (isApprovalDecisionRequest(method, path)) return "approver"
  // Public health is deliberately unauthenticated: never attach a
  // server credential to it, and never require one for it.
  if (method.toUpperCase() === "GET" && path === "health") return "none"
  return "general"
}

/**
 * Honest health: an HTTP 200 health body that itself reports a degraded
 * status or an unconfigured/unavailable database is NOT healthy, even
 * though the request succeeded. Unknown-but-present healthy variants are
 * not second-guessed; only explicit degraded markers fail this check.
 */
export function backendHealthIsOk(
  health: { api?: unknown; status?: unknown; database?: unknown } | null | undefined,
): boolean {
  // Positive shape only (GPT 8275483839): the deployed contract is
  // {api:"healthy", status:"healthy", database:"healthy"}. Anything
  // else — ok/configured, missing fields, degraded markers — is not
  // proof of health.
  if (!health || typeof health !== "object" || Array.isArray(health)) return false
  const field = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "")
  return field(health.status) === "healthy"
    && field(health.database) === "healthy"
    && (health.api === undefined || field(health.api) === "healthy")
}

/** Positive workforce/status shape before the dashboard shows it online. */
const WORKFORCE_POSITIVE_STATUSES = new Set(["online", "healthy", "available", "ready"])
export function workforceStatusIsValid(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false
  const record = body as Record<string, unknown>
  // Positive allowlist only (Astra 8275897925): degraded/offline/unknown
  // statuses must never validate as online, whatever the counts say.
  if (typeof record.status !== "string"
    || !WORKFORCE_POSITIVE_STATUSES.has(record.status.trim().toLowerCase())) return false
  for (const key of [
    "total_agents", "active_agents", "pending_tasks", "running_tasks",
    "completed_tasks", "failed_tasks", "pending_approvals", "artifact_count",
  ]) {
    const value = record[key]
    // Counts are exact non-negative integers; fractional, negative,
    // non-finite or unsafe-huge values are a malformed body.
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return false
  }
  return (record.active_agents as number) <= (record.total_agents as number)
}

/**
 * Workbench session roles required before the proxy may attach the
 * server-side backend credential. Returns null only for the deliberately
 * public health read; every other allowlisted path is protected,
 * including GETs (agents/tasks/approvals/artifacts/events/runs/memory/
 * providers/workforce status), because the proxy supplies the backend
 * token itself. Read policy: any authenticated role (OWNER, MANAGER,
 * EMPLOYEE) may read; mutations stay OWNER/MANAGER; approval decisions
 * stay OWNER-only (B3).
 */
const WORKFLOW_EVENTS_PATH = /^orchestrator\/workflows\/[^/]+\/events(?:\/snapshot)?$/

/** Exact Live Map/Playback event reads (backend contract is OWNER-scoped). */
export function isWorkflowEventsRequest(method: string, path: string): boolean {
  return method.toUpperCase() === "GET" && WORKFLOW_EVENTS_PATH.test(path)
}

export function proxyAuthRoles(method: string, path: string): readonly WorkbenchRole[] | null {
  const verb = method.toUpperCase()
  if (verb === "GET" && path === "health") return null
  if (isApprovalDecisionRequest(verb, path)) return ["OWNER"]
  // Workflow event history is OWNER-only, stricter than ordinary reads.
  if (WORKFLOW_EVENTS_PATH.test(path)) return ["OWNER"]
  if (verb === "GET") return ["OWNER", "MANAGER", "EMPLOYEE"]
  return ["OWNER", "MANAGER"]
}

/**
 * Normalise the server-configured backend base URL. Backend routes live at
 * the root (`/health`, `/agents`, ...; CEO tasks are the `/api/...`
 * exception handled by the proxy), so a configured trailing `/api` segment
 * or trailing slashes would 404 every root route. Returns null for missing
 * or invalid configuration; never echoes the configured value.
 */
export function normalizeBackendBaseUrl(value: string | null | undefined): string | null {
  if (!value) return null
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return null
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null
  if (url.username || url.password || url.search || url.hash) return null
  let pathname = url.pathname.replace(/\/+$/, "")
  if (pathname === "/api") pathname = ""
  else if (pathname.endsWith("/api")) pathname = pathname.slice(0, -"/api".length).replace(/\/+$/, "")
  return `${url.origin}${pathname}`
}

export type BackendFailureKind =
  | "session"
  | "forbidden"
  | "backend-auth"
  | "config"
  | "backend-config"
  | "contract"
  | "timeout"
  | "outcome-unknown"
  | "rate-limited"
  | "unreachable"
  | "server"
  | "unknown"

export interface BackendFailure {
  kind: BackendFailureKind
  message: string
}

// Map (not a plain object) so prototype keys such as "constructor" or
// "__proto__" can never resolve to inherited Object.prototype values
// and yield a failure with kind: undefined (Buchiki 8277160346).
const CANONICAL_CONFIG_DETAILS: ReadonlyMap<string, BackendFailure> = new Map([
  ["gritgrid_ai_api_token and gritgrid_ai_approver_token must be distinct; protected backend requests are unavailable", {
    kind: "config",
    message: "GRITGRID_AI_API_TOKEN and GRITGRID_AI_APPROVER_TOKEN must be distinct on the Workbench server; protected backend requests fail closed before forwarding (names only; never share values).",
  }],
  ["gritgrid_ai_api_url is not configured", {
    kind: "config",
    message: "The Workbench server is missing a valid GRITGRID_AI_API_URL (in production an HTTPS public backend origin, no credentials or query string). Check the Workbench server environment, not the backend.",
  }],
  ["gritgrid_ai_api_url is not configured or is invalid", {
    kind: "config",
    message: "The Workbench server is missing a valid GRITGRID_AI_API_URL (in production an HTTPS public backend origin, no credentials or query string). Check the Workbench server environment, not the backend.",
  }],
  ["gritgrid_ai_api_url must be an https public backend origin in production", {
    kind: "config",
    message: "The Workbench server is missing a valid GRITGRID_AI_API_URL (in production an HTTPS public backend origin, no credentials or query string). Check the Workbench server environment, not the backend.",
  }],
  ["gritgrid_ai_approver_token is not configured; approval decisions are unavailable", {
    kind: "config",
    message: "Approval decisions are unavailable: GRITGRID_AI_APPROVER_TOKEN is not configured on the Workbench server. Other backend data is unaffected.",
  }],
  ["gritgrid_ai_api_token is not configured; protected backend requests are unavailable", {
    kind: "config",
    message: "The Workbench server is missing GRITGRID_AI_API_TOKEN, so protected backend requests fail closed before forwarding. Set it on the Workbench server to match the backend API_AUTH_TOKEN (names only; never share values). Public health is unaffected.",
  }],
  ["api principal token configuration is invalid", {
    kind: "backend-config",
    message: "The backend rejected its own authentication configuration (Render API_PRINCIPAL_TOKENS / API_AUTH_TOKEN). Workbench environment variables cannot fix this; check the backend service configuration (names only; never share values).",
  }],
  ["api authentication is not configured", {
    kind: "backend-config",
    message: "The backend rejected its own authentication configuration (Render API_PRINCIPAL_TOKENS / API_AUTH_TOKEN). Workbench environment variables cannot fix this; check the backend service configuration (names only; never share values).",
  }],
])

/**
 * Classify a failed dashboard/proxy request so auth, configuration and
 * contract problems are never misreported as backend downtime.
 * `status` is the HTTP status seen by the browser (0 = network/timeout).
 */
export function classifyBackendFailure(
  status: number,
  detail?: string,
  outcomeUnknown?: boolean,
): BackendFailure {
  const text = (detail ?? "").trim().toLowerCase()
  // Authoritative method-aware signal (AiApiError.outcomeUnknown):
  // when the caller supplies it, it decides — a true flag is
  // outcome-unknown whatever status/detail accompany it, and a
  // false flag (definite 4xx, marked pre-forward, any read) must
  // not be reclassified by a spoofed outcome-unknown detail prefix.
  // The detail-prefix path below remains only for legacy callers
  // that cannot supply the flag.
  if (outcomeUnknown === true) {
    return {
      kind: "outcome-unknown",
      message:
        "The outcome is unknown — the backend may already have applied this change. Check the persisted state before retrying; do not resubmit blindly.",
    }
  }
  // Anti-spoof (GPT 8276803082): only our canonical outcome-unknown
  // detail prefixes classify as outcome-unknown. An upstream/user
  // detail merely containing the phrase (e.g. a 401 note) must not
  // mask session/forbidden/config classification. Exact-prefix copy
  // by a hostile upstream remains a bounded residual: it can only
  // make the UI more cautious (check-before-retry), never invite a
  // duplicate retry.
  if (
    outcomeUnknown === undefined
    && (text.startsWith("ai workforce backend outcome is unknown")
      || text.startsWith("ai workforce backend timed out; the outcome is unknown"))
  ) {
    // Outcome-unknown wins first (Astra 8275897925): a post-forward
    // ambiguous mutation failure must never be reclassified as session,
    // forbidden, backend-auth, config, timeout or unreachable, whatever
    // status/detail accompanies it — that invites a duplicate retry.
    return {
      kind: "outcome-unknown",
      message:
        "The outcome is unknown — the backend may already have applied this change. Check the persisted state before retrying; do not resubmit blindly.",
    }
  }
  if (status === 401) {
    return { kind: "session", message: "Your session has expired. Sign in again to continue." }
  }
  if (status === 403) {
    return { kind: "forbidden", message: "You are not authorized for this action." }
  }
  if (status === 429) {
    // Status only (a detail substring must not spoof this). Reads pass
    // 429 through: wait, then retry. Mutations never surface a raw 429
    // here — route/client convert post-forward mutation 429 to the
    // canonical outcome-unknown detail, which wins above.
    return {
      kind: "rate-limited",
      message: "The backend is rate-limiting requests. Wait a moment before retrying.",
    }
  }
  // Exact canonical diagnostics only (GPT 8277023149): no prefix or
  // substring search, so an arbitrary detail cannot steer classification
  // by embedding a known env name.
  const approverAuth =
    text === "ai backend authentication failed; check gritgrid_ai_approver_token"
    || text === "ai backend authentication failed for approval decision (upstream 403); check gritgrid_ai_approver_token matches the workbench-approver principal in backend api_principal_tokens"
  if (status === 502 && (approverAuth
    || text === "ai backend authentication failed; check gritgrid_ai_api_token")) {
    if (approverAuth) {
      return {
        kind: "backend-auth",
        message:
          "The backend rejected the Workbench approver credential. This is a configuration problem, not downtime — check GRITGRID_AI_APPROVER_TOKEN on the Workbench server against the workbench-approver principal in the backend API_PRINCIPAL_TOKENS (names only; never share values).",
      }
    }
    return {
      kind: "backend-auth",
      message:
        "The backend rejected the Workbench service credential. This is a configuration problem, not downtime — check GRITGRID_AI_API_TOKEN on the Workbench server against the backend API_AUTH_TOKEN (names only; never share values).",
    }
  }
  const configKind = status === 503 ? CANONICAL_CONFIG_DETAILS.get(text) : undefined
  if (configKind) {
    // Ported from PR #11: a 503 "configuration" detail can come from two
    // different servers and must not be conflated (2026-12-22 production
    // incident). Exact-match map only (GPT 8277023149): a detail merely
    // starting gritgrid_ai_ or embedding an env name is not config.
    // Env var NAMES only — values are never echoed.
    return { kind: configKind.kind, message: configKind.message }
  }
  if (status === 504) { // status only: a "timed out" substring must not spoof timeout
    return { kind: "timeout", message: "The backend did not respond in time. It may be starting up or overloaded." }
  }
  if (status === 404) {
    return {
      kind: "contract",
      message: "The backend does not expose an endpoint the dashboard expects (API contract mismatch).",
    }
  }
  if (status === 502 || status === 503 || status === 0) {
    return { kind: "unreachable", message: "Backend unavailable. Check the API connection." }
  }
  if (status >= 500) {
    return { kind: "server", message: "The backend encountered an error." }
  }
  return { kind: "unknown", message: "The backend could not complete that request." }
}

/**
 * A decoded proxy path segment is safe only as a single segment: empty,
 * dot, slash/backslash-bearing (e.g. an encoded %2F the framework has
 * already decoded) or control-character segments are rejected before
 * the path is re-encoded, so they can never synthesise a different
 * upstream route such as agents/{name}/run.
 */
export function isSafeProxySegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !/[\u0000-\u001f\u007f]/.test(segment)
  )
}

export const PROXY_BODY_MAX_BYTES = 256 * 1024
/** Overall deadline for receiving a mutation request body pre-forward. */
export const PROXY_REQUEST_BODY_TIMEOUT_MS = 10_000
/** A stream cancel must never hang the handler either. */
export const PROXY_STREAM_CANCEL_TIMEOUT_MS = 250

/** Run a stream cancel with a hard bound; a hung cancel is abandoned. */
export async function cancelBounded(
  cancel: () => Promise<unknown>,
  timeoutMs: number = PROXY_STREAM_CANCEL_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.resolve().then(cancel).catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs) }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export type ProxyBodyReadResult =
  | { ok: true; body: string }
  | { ok: false; reason: "too-large" | "timeout" | "error" }

/**
 * Read a request body under both a byte cap and an overall deadline
 * (Astra 8275897925): a slow-drip body at/under the cap must not hold
 * the handler pre-forward indefinitely, cancels are bounded, and a
 * null body is simply empty — there is no unbounded text() fallback.
 */
export async function readBoundedProxyBody(
  body: ReadableStream<Uint8Array> | null | undefined,
  maxBytes: number = PROXY_BODY_MAX_BYTES,
  deadlineMs: number = PROXY_REQUEST_BODY_TIMEOUT_MS,
  cancelTimeoutMs: number = PROXY_STREAM_CANCEL_TIMEOUT_MS,
): Promise<ProxyBodyReadResult> {
  if (!body) return { ok: true, body: "" }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  const deadline = Date.now() + deadlineMs
  try {
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        await cancelBounded(() => reader.cancel(), cancelTimeoutMs)
        return { ok: false, reason: "timeout" }
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const read = await Promise.race([
        reader.read().then(
          (result) => ({ kind: "read" as const, result }),
          () => ({ kind: "error" as const }),
        ),
        new Promise<{ kind: "timeout" }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), remaining)
        }),
      ]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
      if (read.kind === "timeout") {
        await cancelBounded(() => reader.cancel(), cancelTimeoutMs)
        return { ok: false, reason: "timeout" }
      }
      if (read.kind === "error") {
        await cancelBounded(() => reader.cancel(), cancelTimeoutMs)
        return { ok: false, reason: "error" }
      }
      const { done, value } = read.result
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await cancelBounded(() => reader.cancel(), cancelTimeoutMs)
        return { ok: false, reason: "too-large" }
      }
      chunks.push(value)
    }
  } finally {
    try { reader.releaseLock() } catch { /* already released/cancelled */ }
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength }
  return { ok: true, body: new TextDecoder().decode(merged) }
}
export const PROXY_READ_RESPONSE_MAX_BYTES = 2 * 1024 * 1024
export const PROXY_MUTATION_RESPONSE_MAX_BYTES = 1024 * 1024

/** Content-Length precheck: a declared oversize body is rejected pre-read. */
export function proxyContentLengthTooLarge(header: string | null): boolean {
  if (header === null) return false
  const value = Number(header.trim())
  return !Number.isFinite(value) || value < 0 || value > PROXY_BODY_MAX_BYTES
}

/**
 * CSRF defence for cookie-authenticated mutations: when the browser
 * sends Origin it must be this origin, and Sec-Fetch-Site, when
 * present, must be same-origin (or none for browser-initiated
 * navigations, which cannot carry a JSON body here). Absent headers
 * (non-browser clients, tests) are not treated as proof either way;
 * the session/role check still applies.
 */
export function mutationOriginAllowed(
  requestOrigin: string,
  originHeader: string | null,
  secFetchSite: string | null,
): boolean {
  if (originHeader !== null && originHeader !== requestOrigin) return false
  if (secFetchSite !== null && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false
  }
  return true
}

/** JSON mutations only; a form-encoded cross-site POST can never ride in. */
export function mutationContentTypeAllowed(contentType: string | null): boolean {
  if (contentType === null) return true
  return /^application\/json(?:\s*;.*)?$/i.test(contentType.trim())
}

export const READ_UPSTREAM_TIMEOUT_MS = 25_000
export const MUTATION_UPSTREAM_TIMEOUT_MS = 60_000

/**
 * Timeout classes (G-W3): reads get a cold-start-tolerant bound;
 * synchronous mutations (execute/resume/decision/objective runs) get
 * the long bound, and a timeout there is an unknown outcome, never a
 * safe-to-retry failure.
 */
export function proxyUpstreamTimeoutMs(method: string, path: string): number {
  void path
  return method.toUpperCase() === "GET"
    ? READ_UPSTREAM_TIMEOUT_MS
    : MUTATION_UPSTREAM_TIMEOUT_MS
}

export function isMutationMethod(method: string): boolean {
  return method.toUpperCase() !== "GET"
}

/** Expand an IPv6 literal to its eight 16-bit groups, or null. */
function ipv6Groups(host: string): number[] | null {
  let text = host
  const v4Tail = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)
  if (v4Tail) {
    const octets = v4Tail.slice(1).map(Number)
    if (octets.some((o) => o > 255)) return null
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    text = `${text.slice(0, v4Tail.index)}${hi}:${lo}`
  }
  const halves = text.split("::")
  if (halves.length > 2) return null
  const parse = (part: string): number[] | null => {
    if (part === "") return []
    const groups = part.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN))
    return groups.some(Number.isNaN) ? null : groups
  }
  const left = parse(halves[0])
  const right = halves.length === 2 ? parse(halves[1]) : []
  if (!left || !right) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  if (left.length + right.length > 7) return null
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right]
}

/**
 * Loopback/private/link-local/internal/reserved hostnames must not be a
 * production backend. This is a literal-host guard only: a public DNS
 * name that rebinds/resolves to a private address is NOT detected here
 * (documented residual; the configured origin is operator-controlled).
 */
export function isPrivateBackendHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "")
  if (
    host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
    || host.endsWith(".internal") || host.endsWith(".lan") || host.endsWith(".home")
    || host.endsWith(".corp") || host.endsWith(".intranet") || host.endsWith(".home.arpa")
    // Reserved / special-use suffixes (Astra 8275897925).
    || host.endsWith(".localdomain") || host.endsWith(".private")
    || host.endsWith(".arpa") || host.endsWith(".onion") || host.endsWith(".test")
    || host.endsWith(".example") || host.endsWith(".invalid") || host.endsWith(".alt")
  ) return true
  const v4Private = (a: number, b: number, c: number) =>
    a === 0 || a === 10 || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) // CGNAT
    || (a === 192 && b === 0 && c === 0)
    || (a === 192 && b === 0 && c === 2) // TEST-NET-1
    || (a === 198 && (b === 18 || b === 19)) // benchmarking
    || (a === 198 && b === 51 && c === 100) // TEST-NET-2
    || (a === 203 && b === 0 && c === 113) // TEST-NET-3
    || (a === 192 && b === 88 && c === 99) // 6to4 relay anycast (deprecated)
    || (a === 192 && b === 31 && c === 196) // AS112
    || (a === 192 && b === 52 && c === 193) // AMT
    || (a === 192 && b === 12 && c === 109) // AS112-v4
    || (a === 192 && b === 175 && c === 48) // direct delegation AS112
    || a >= 224 // multicast + reserved
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4) return v4Private(Number(v4[1]), Number(v4[2]), Number(v4[3]))
  if (host.includes(":")) {
    const g = ipv6Groups(host)
    if (!g) return true // unparseable IPv6 literal fails closed
    const [g0, g1, g2] = g
    if (g.every((x) => x === 0)) return true // :: unspecified
    if (g.slice(0, 6).every((x) => x === 0)) return true // ::1 + IPv4-compatible ::/96
    if (g0 === 0 && g1 === 0 && g2 === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) return true // IPv4-mapped
    if (g0 === 0x0064 && g1 === 0xff9b) return true // NAT64 64:ff9b::/96 + local-use 64:ff9b:1::/48 (embedded IPv4)
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g[3] === 0) return true // 100::/64 discard-only
    if (g0 === 0x2001 && (g1 & 0xfe00) === 0) return true // 2001::/23 IETF special-purpose (Teredo/benchmark/AMT/AS112/ORCHID/Drone)
    if (g0 === 0x2001 && g1 === 0x0002) return true // benchmarking 2001:2::/48
    if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) return true // ORCHID 2001:10::/28 + ORCHIDv2 2001:20::/28
    if (g0 === 0x2001 && g1 === 0x0db8) return true // documentation 2001:db8::/32
    if (g0 === 0x2002) return true // 6to4 2002::/16 (embedded IPv4)
    if (g0 === 0x3fff && (g1 & 0xf000) === 0) return true // documentation 3fff::/20
    if (g0 === 0x5f00) return true // SRv6 SIDs 5f00::/16
    if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7 ULA
    if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    if ((g0 & 0xffc0) === 0xfec0) return true // fec0::/10 site-local (deprecated)
    if ((g0 & 0xff00) === 0xff00) return true // multicast
    return false
  }
  // Single-label hosts (backend/metadata/intranet/…) are never a public
  // production origin; a public backend needs a dotted FQDN.
  if (!host.includes(".")) return true
  return false
}

/**
 * In production the backend base must be HTTPS on a public host; a
 * deployed localhost/http default is a named config error, never a
 * silent unauthenticated or plaintext forward. Local development
 * keeps http://127.0.0.1 working.
 */
export function backendBaseUrlAllowedForEnv(
  normalized: string,
  nodeEnv: string | undefined,
): boolean {
  if (nodeEnv !== "production") return true
  try {
    const url = new URL(normalized)
    // Default port only in production (GPT 8276803082): an arbitrary
    // port (https://host:8443, :22, ...) is not the public backend
    // origin. URL normalises an explicit :443 away, so port must be
    // empty. Local development keeps explicit ports.
    return url.protocol === "https:" && !isPrivateBackendHostname(url.hostname)
      && url.port === ""
      && (url.pathname === "/" || url.pathname === "")
  } catch {
    return false
  }
}
