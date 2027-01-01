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
export function workforceStatusIsValid(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false
  const record = body as Record<string, unknown>
  if (typeof record.status !== "string" || record.status.trim() === "") return false
  for (const key of [
    "total_agents", "active_agents", "pending_tasks", "running_tasks",
    "completed_tasks", "failed_tasks", "pending_approvals", "artifact_count",
  ]) {
    const value = record[key]
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return false
  }
  return true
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
  | "unreachable"
  | "server"
  | "unknown"

export interface BackendFailure {
  kind: BackendFailureKind
  message: string
}

/**
 * Classify a failed dashboard/proxy request so auth, configuration and
 * contract problems are never misreported as backend downtime.
 * `status` is the HTTP status seen by the browser (0 = network/timeout).
 */
export function classifyBackendFailure(status: number, detail?: string): BackendFailure {
  const text = (detail ?? "").toLowerCase()
  if (status === 401) {
    return { kind: "session", message: "Your session has expired. Sign in again to continue." }
  }
  if (status === 403) {
    return { kind: "forbidden", message: "You are not authorized for this action." }
  }
  if (status === 502 && text.includes("authentication failed")) {
    if (text.includes("gritgrid_ai_approver_token") || text.includes("api_principal_tokens")) {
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
  if (status === 503 && (text.includes("not configured") || text.includes("configuration"))) {
    // Ported from PR #11: a 503 "configuration" detail can come from two
    // different servers and must not be conflated (2026-12-22 production
    // incident: every Workbench env name was present, yet the UI blamed
    // the Workbench server while the backend rejected its own
    // principal-token configuration). The proxy passes upstream 503
    // payloads through unchanged, so the detail identifies the side.
    // Env var NAMES only — values are never echoed.
    if (text.includes("gritgrid_ai_api_url")) {
      return {
        kind: "config",
        message:
          "The Workbench server is missing a valid GRITGRID_AI_API_URL (https origin, no credentials or query string). Check the Workbench server environment, not the backend.",
      }
    }
    if (text.includes("gritgrid_ai_approver_token")) {
      return {
        kind: "config",
        message:
          "Approval decisions are unavailable: GRITGRID_AI_APPROVER_TOKEN is not configured on the Workbench server. Other backend data is unaffected.",
      }
    }
    if (text.includes("gritgrid_ai_api_token")) {
      return {
        kind: "config",
        message:
          "The Workbench server is missing GRITGRID_AI_API_TOKEN, so protected backend requests fail closed before forwarding. Set it on the Workbench server to match the backend API_AUTH_TOKEN (names only; never share values). Public health is unaffected.",
      }
    }
    if (
      text.includes("principal token configuration") ||
      text.includes("api authentication is not configured")
    ) {
      return {
        kind: "backend-config",
        message:
          "The backend rejected its own authentication configuration (Render API_PRINCIPAL_TOKENS / API_AUTH_TOKEN: malformed JSON, a token shared between principals, the approver token equal to the shared token, surrounding whitespace, or a reserved principal name). Workbench environment variables cannot fix this; the backend service configuration must be corrected and redeployed. Health checks can still pass while protected data fails closed.",
      }
    }
    return {
      kind: "config",
      message:
        "A server configuration problem is blocking the backend connection. Check the Workbench GRITGRID_AI_API_URL/token settings and the backend authentication configuration.",
    }
  }
  if (text.includes("outcome is unknown") || text.includes("outcome unknown")) {
    // A post-forward ambiguous mutation failure must never be
    // reclassified as a generic retryable timeout/unavailable.
    return {
      kind: "outcome-unknown",
      message:
        "The outcome is unknown — the backend may already have applied this change. Check the persisted state before retrying; do not resubmit blindly.",
    }
  }
  if (status === 504 || text.includes("timed out")) {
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

/** Loopback/private/link-local/internal hostnames must not be a production backend. */
export function isPrivateBackendHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "")
  if (
    host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
    || host.endsWith(".internal") || host.endsWith(".lan") || host.endsWith(".home")
    || host.endsWith(".corp") || host.endsWith(".intranet") || host.endsWith(".home.arpa")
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
    || a >= 224 // multicast + reserved
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4) return v4Private(Number(v4[1]), Number(v4[2]), Number(v4[3]))
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return true
    if (/^fe[89ab][0-9a-f]:/.test(host)) return true // fe80::/10 link-local
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true // fc00::/7 ULA
    if (/^ff[0-9a-f]{2}:/.test(host)) return true // multicast
    if (host.startsWith("2001:db8:") || host === "2001:db8::") return true
    const mapped = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
    if (mapped) return v4Private(Number(mapped[1]), Number(mapped[2]), Number(mapped[3]))
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16)
      const lo = parseInt(mappedHex[2], 16)
      return v4Private(hi >> 8, hi & 0xff, lo >> 8)
    }
  }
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
    return url.protocol === "https:" && !isPrivateBackendHostname(url.hostname)
      && (url.pathname === "/" || url.pathname === "")
  } catch {
    return false
  }
}
