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

export type BackendTokenKind = "general" | "approver"

export function selectBackendTokenKind(method: string, path: string): BackendTokenKind {
  return isApprovalDecisionRequest(method, path) ? "approver" : "general"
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
export function proxyAuthRoles(method: string, path: string): readonly WorkbenchRole[] | null {
  const verb = method.toUpperCase()
  if (verb === "GET" && path === "health") return null
  if (isApprovalDecisionRequest(verb, path)) return ["OWNER"]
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
    return {
      kind: "backend-auth",
      message:
        "The backend rejected the Workbench service credential. This is a configuration problem, not downtime — check the server-side API token settings.",
    }
  }
  if (status === 503 && (text.includes("not configured") || text.includes("configuration"))) {
    // A 503 "configuration" detail can come from two different servers and
    // must not be conflated (2026-12-22 production incident: the Workbench
    // env names were all present, yet the UI blamed the Workbench server
    // while the backend rejected its own principal-token configuration).
    // The proxy passes upstream 503 payloads through unchanged, so the
    // detail text identifies which side is misconfigured. Env var NAMES
    // only — values are never echoed.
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
    if (
      text.includes("principal token configuration") ||
      text.includes("api authentication is not configured")
    ) {
      return {
        kind: "backend-config",
        message:
          "The backend rejected its own authentication configuration (Render API_PRINCIPAL_TOKENS / API_AUTH_TOKEN: malformed JSON, a token shared between principals, the approver token equal to the shared token, surrounding whitespace, or a reserved principal name). Workbench environment variables cannot fix this; the backend service configuration must be corrected and redeployed.",
      }
    }
    return {
      kind: "config",
      message:
        "A server configuration problem is blocking the backend connection. Check the Workbench GRITGRID_AI_API_URL/token settings and the backend authentication configuration.",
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
