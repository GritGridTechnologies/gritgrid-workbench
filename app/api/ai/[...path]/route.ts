import { NextRequest, NextResponse } from "next/server"
import {
  BackendAbortedBeforeForwardError,
  BackendConfigError,
  BackendOutcomeUnknownError,
  BackendTimeoutError,
  BackendUnreachableError,
  proxyAiRequest,
} from "@/lib/ai/client"
import { AuthError, requireRole } from "@/lib/auth-server"
import {
  isApprovalDecisionRequest,
  isMutationMethod,
  isSafeProxySegment,
  mutationContentTypeAllowed,
  mutationOriginAllowed,
  proxyContentLengthTooLarge,
  readBoundedProxyBody,
  proxyAuthRoles,
  proxyUpstreamTimeoutMs,
  selectBackendTokenKind,
} from "@/lib/workbench-helpers"
import {
  isAllowedAiMethodPath,
  isAllowedAiPath,
  isBackendAbsentAiPath,
  validateProxyQuery,
} from "@/lib/ceo-centre"

const noStore = { "Cache-Control": "private, no-store, max-age=0", "X-Content-Type-Options": "nosniff" }

/**
 * Canonical browser-facing detail for a definite upstream 4xx.
 * The upstream body is never forwarded verbatim: a backend 4xx
 * detail can echo request data, internal paths or credential
 * diagnostics, and the browser only needs the status semantics
 * (401/decision-403 are canonicalised separately above; mutation
 * 408/429 never reach here, they are outcome-unknown 504; read
 * 408/429 and mutation 425 keep their definite status, and read
 * 429 keeps its clamped Retry-After). Workbench-generated
 * pre-forward diagnostics are generated in this file and are
 * unaffected.
 */
/**
 * Canonical browser-facing detail for an upstream read 5xx (GPT
 * 8280391683 / Astra R190 carried P2): status preserved, body never
 * forwarded verbatim — a backend 5xx detail can carry stack traces,
 * internal paths or credential diagnostics, including on public
 * unauthenticated health. The only exception is an exact-match 503
 * backend-config detail (the two canonical strings the classifier
 * exact-matches); extra upstream fields are dropped even then.
 * Mutation 5xx never reach here (outcome-unknown 504 above).
 */
const CANONICAL_BACKEND_CONFIG_503_DETAILS: ReadonlySet<string> = new Set([
  "API principal token configuration is invalid",
  "API authentication is not configured",
])
function upstreamServerErrorDetail(status: number): string {
  switch (status) {
    case 500: return "AI backend encountered an internal error"
    case 502: return "AI backend gateway error"
    case 503: return "AI backend is unavailable"
    case 504: return "AI backend gateway timed out"
    default: return `AI backend returned ${status}`
  }
}
function readServerErrorPayload(status: number, payload: string): string {
  if (status === 503) {
    try {
      const parsed: unknown = JSON.parse(payload)
      if (parsed && typeof parsed === "object" && "detail" in parsed
        && typeof parsed.detail === "string"
        && CANONICAL_BACKEND_CONFIG_503_DETAILS.has(parsed.detail)) {
        return JSON.stringify({ detail: parsed.detail })
      }
    } catch { /* invalid JSON: canonicalise below */ }
  }
  return JSON.stringify({ detail: upstreamServerErrorDetail(status) })
}

function upstreamClientErrorDetail(status: number): string {
  switch (status) {
    case 400: return "AI backend rejected the request as invalid"
    case 403: return "AI backend refused this request"
    case 404: return "AI backend resource was not found"
    case 405: return "AI backend does not allow this method"
    case 408: return "AI backend request timed out"
    case 409: return "AI backend reported a conflict with the current state"
    case 410: return "AI backend resource is no longer available"
    case 413: return "AI backend rejected the request as too large"
    case 415: return "AI backend does not accept this content type"
    case 422: return "AI backend could not validate the request"
    case 425: return "AI backend was not ready to process the request"
    case 429: return "AI backend rate limit reached"
    default: return `AI backend returned ${status}`
  }
}

async function handle(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  const startedAt = Date.now()
  const requestId = crypto.randomUUID()
  const { path: segments } = await context.params
  const path = segments.map((segment) => encodeURIComponent(segment)).join("/")
  if (isBackendAbsentAiPath(path)) {
    // Backend-absent Techie/catalog/workflow-events shapes: clear
    // pre-upstream unavailable, no credential attached (GPT 8275483839).
    return NextResponse.json(
      { detail: "This AI endpoint is not available on the deployed backend" },
      { status: 404, headers: { ...noStore, "X-Workbench-Pre-Forward": "backend-absent-route" } },
    )
  }
  if (!isAllowedAiPath(path)) {
    return NextResponse.json({ detail: "AI endpoint is not available" }, { status: 404, headers: { ...noStore, "X-Workbench-Pre-Forward": "route-not-allowed" } })
  }

  if (!segments.every(isSafeProxySegment)) {
    // Decoded slash/backslash/dot segments (e.g. %2F) must never
    // synthesise a different upstream route.
    return NextResponse.json({ detail: "AI endpoint is not available" }, { status: 404, headers: { ...noStore, "X-Workbench-Pre-Forward": "unsafe-segment" } })
  }
  if (!isAllowedAiMethodPath(request.method, path)) {
    // Method+path allowlist (G-W3): a known path never authorises
    // every verb; reject before auth/upstream so no backend
    // credential is attached to a non-contract shape.
    return NextResponse.json(
      { detail: "Method is not available for this AI endpoint" },
      { status: 405, headers: { ...noStore, "X-Workbench-Pre-Forward": "method-not-allowed" } },
    )
  }
  if (isMutationMethod(request.method)) {
    const originAllowed = mutationOriginAllowed(
      request.nextUrl.origin,
      request.headers.get("origin"),
      request.headers.get("sec-fetch-site"),
    )
    if (!originAllowed || !mutationContentTypeAllowed(request.headers.get("content-type"))) {
      return NextResponse.json(
        { detail: "Cross-site or non-JSON mutation requests are not accepted" },
        { status: 403, headers: { ...noStore, "X-Workbench-Pre-Forward": "csrf-rejected" } },
      )
    }
  }

  const decision = isApprovalDecisionRequest(request.method, path)
  if (decision && request.nextUrl.search) {
    // Exact decision routes only: a query string variant is rejected
    // before auth/upstream so it can never select the approver token.
    return NextResponse.json({ detail: "Approval decision route does not accept a query string" }, { status: 400, headers: noStore })
  }
  const query = validateProxyQuery(request.method, path, request.nextUrl.search)
  if (!query.ok) {
    // Bounded query allowlist (P2-1): unknown/duplicate/oversized/
    // malformed parameters fail closed pre-upstream, after the
    // backend-absent/allowlist/method/CSRF checks and before auth,
    // token selection or upstream. The diagnostic never echoes the
    // rejected query. Only the canonically rebuilt search crosses.
    return NextResponse.json(
      { detail: "Query parameters are not accepted for this AI endpoint" },
      { status: 400, headers: { ...noStore, "X-Workbench-Pre-Forward": "query-not-allowed" } },
    )
  }
  const authRoles = proxyAuthRoles(request.method, path)
  if (authRoles) {
    try {
      // Every protected path requires a Workbench session before the
      // proxy attaches the server-side backend credential — including
      // GETs. Only GET health is public. Approval decisions remain
      // OWNER-only (B3); reads allow OWNER/MANAGER/EMPLOYEE.
      await requireRole(authRoles)
    } catch (error) {
      if (error instanceof AuthError) {
        return NextResponse.json({ detail: error.message }, { status: error.status, headers: noStore })
      }
      return NextResponse.json(
        { detail: "Authentication service is unavailable" },
        { status: 503, headers: { ...noStore, "X-Workbench-Pre-Forward": "auth-unavailable" } },
      )
    }
  }

  try {
    if (request.signal?.aborted) {
      // Client already gone before forwarding (R89): never read/forward
      // a mutation nobody is waiting for; pre-forward, not outcome-unknown.
      return NextResponse.json(
        { detail: "Request was aborted before forwarding" },
        { status: 408, headers: { ...noStore, "X-Workbench-Pre-Forward": "aborted-before-forward" } },
      )
    }
    // Bound before buffering: Content-Length precheck, then streaming
    // cap so an oversized/lying-length body is rejected while reading,
    // never fully buffered first.
    if (request.method !== "GET" && proxyContentLengthTooLarge(request.headers.get("content-length"))) {
      // Pre-forward like the streaming-cap 413 below: never forwarded,
      // so the marker must say so (GPT 8277730559 residual). Without
      // it a mutation 413 is indistinguishable from an upstream one.
      return NextResponse.json(
        { detail: "Request body is too large" },
        { status: 413, headers: { ...noStore, "X-Workbench-Pre-Forward": "body-too-large" } },
      )
    }
    let body: string | undefined
    if (request.method !== "GET") {
      // Byte cap + overall deadline + bounded cancel, pre-forward
      // (Astra 8275897925): a slow-drip body cannot hold the handler,
      // and a null body is empty — no unbounded text fallback.
      const read = await readBoundedProxyBody(request.body)
      if (!read.ok) {
        if (read.reason === "timeout") {
          return NextResponse.json(
            { detail: "Request body timed out before forwarding" },
            { status: 408, headers: { ...noStore, "X-Workbench-Pre-Forward": "body-timeout" } },
          )
        }
        if (read.reason === "too-large") {
          return NextResponse.json(
            { detail: "Request body is too large" },
            { status: 413, headers: { ...noStore, "X-Workbench-Pre-Forward": "body-too-large" } },
          )
        }
        return NextResponse.json(
          { detail: "Request body could not be read" },
          { status: 400, headers: { ...noStore, "X-Workbench-Pre-Forward": "body-unreadable" } },
        )
      }
      body = read.body || undefined
    }
    const upstreamPath = path === "agents/ceo/tasks" ? `/api/${path}` : `/${path}`
    const response = await proxyAiRequest(
      `${upstreamPath}${query.search}`,
      // Forward the client-disconnect signal so a gone browser cancels
      // the upstream wait instead of running to the full timeout (R89).
      // Only method/body/signal cross: no caller headers ever do.
      { method: request.method, body: body || undefined, signal: request.signal },
      selectBackendTokenKind(request.method, path),
      proxyUpstreamTimeoutMs(request.method, path),
    )
    // Sanitized per-endpoint diagnostic: path template, status, latency,
    // correlation id. Never headers, tokens, query values, or bodies.
    console.info(JSON.stringify({
      event: "workbench-ai-proxy", requestId, method: request.method, path,
      status: response.status, ms: Date.now() - startedAt,
    }))
    const payload = await response.text()
    if (response.status === 204 || response.status === 205) {
      // Definitive no-content: a body (even "") with 204/205 throws in
      // the Response constructor; preserve the status with null body.
      return new NextResponse(null, {
        status: response.status,
        headers: { ...noStore, "X-Request-Id": requestId },
      })
    }
    if (isMutationMethod(request.method) && (response.status >= 500 || response.status === 408 || response.status === 429)) {
      // Any post-forward mutation 5xx — and upstream 408/429, which may
      // arrive after the backend persisted (Astra 8276089174 P1; 429
      // Astra review 6582266082 / GPT 8277552335: no proven
      // pre-side-effect contract, so a rate-limit response cannot prove
      // the mutation was not applied) —
      // is outcome-unknown regardless of
      // upstream detail (Astra 8275897925 P1): the backend may have
      // persisted before failing, so its detail must never invite a
      // duplicate retry. (425 Too Early is deliberately not mapped:
      // it means the request was not processed, so it stays a
      // definitive retryable response.) Pre-forward config failures
      // never reach here
      // (BackendConfigError below, explicitly marked pre-forward).
      return NextResponse.json(
        { detail: "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly" },
        { status: 504, headers: noStore },
      )
    }
    if (response.status === 304) {
      // 304 pinned (GPT 8276803082): the proxy never sends
      // conditional headers upstream, so 304 is a contract
      // violation, never a cached success — mutation outcome
      // unknown, read unavailable. No Location/Set-Cookie copied.
      return isMutationMethod(request.method)
        ? NextResponse.json(
            { detail: "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly" },
            { status: 504, headers: noStore },
          )
        : NextResponse.json(
            { detail: "AI Workforce backend is unavailable" },
            { status: 502, headers: noStore },
          )
    }
    if (response.status >= 300 && response.status < 400) {
      // Redirects are never followed or copied (no Location/Set-Cookie);
      // a redirected mutation is an unknown outcome.
      return isMutationMethod(request.method)
        ? NextResponse.json(
            { detail: "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly" },
            { status: 504, headers: noStore },
          )
        : NextResponse.json(
            { detail: "AI Workforce backend is unavailable" },
            { status: 502, headers: noStore },
          )
    }
    const upstreamContentType = response.headers.get("Content-Type") ?? ""
    if (payload && !/^application\/json(?:\s*;.*)?$/i.test(upstreamContentType.trim())) {
      return isMutationMethod(request.method)
        ? NextResponse.json(
            { detail: "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly" },
            { status: 504, headers: noStore },
          )
        : NextResponse.json(
            { detail: "AI Workforce backend is unavailable" },
            { status: 502, headers: noStore },
          )
    }
    if (response.status >= 200 && response.status < 300) {
      // Invalid/empty/null/scalar JSON on a 2xx is not a typed
      // success (object/array only; a bare string/number/boolean
      // must never pass as a typed payload)
      // (204/205 handled above): mutation -> outcome-unknown (may be
      // persisted), read -> unavailable.
      let parsed: unknown
      try { parsed = JSON.parse(payload) } catch { parsed = null }
      if (parsed === null || typeof parsed !== "object") {
        return isMutationMethod(request.method)
          ? NextResponse.json(
              { detail: "AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly" },
              { status: 504, headers: noStore },
            )
          : NextResponse.json(
              { detail: "AI Workforce backend is unavailable" },
              { status: 502, headers: noStore },
            )
      }
    }
    if (response.status === 401) {
      return NextResponse.json(
        {
          detail: decision
            ? "AI backend authentication failed; check GRITGRID_AI_APPROVER_TOKEN"
            : "AI backend authentication failed; check GRITGRID_AI_API_TOKEN",
        },
        { status: 502, headers: noStore },
      )
    }
    if (decision && response.status === 403) {
      // An upstream 403 on an approval decision means the approver
      // credential was accepted as an identity but not authorised as
      // the workbench-approver principal (or vice versa). Surface a
      // backend-auth diagnostic naming both sides (names only, never
      // values) instead of a bare forbidden that blames the session.
      // Non-decision 403s pass through unchanged below.
      return NextResponse.json(
        {
          detail:
            "AI backend authentication failed for approval decision (upstream 403); check GRITGRID_AI_APPROVER_TOKEN matches the workbench-approver principal in backend API_PRINCIPAL_TOKENS",
        },
        { status: 502, headers: noStore },
      )
    }
    // Read 429 passes through (mutations were converted above). Forward
    // a strictly numeric Retry-After (delta-seconds, clamped 1-300s) so the UI can wait;
    // any other upstream header/value is dropped, never copied verbatim.
    const retryAfter = response.status === 429 ? response.headers.get("Retry-After") : null
    // Definite upstream 4xx and read 5xx: preserve the status (and
    // read-429 Retry-After above) but replace the body with the
    // canonical Workbench detail — scalar/invalid/empty/nested JSON
    // bodies are replaced the same way, never echoed; only an
    // exact-match canonical backend-config 503 detail survives (see
    // readServerErrorPayload). 2xx data passes through as before.
    const clientPayload =
      response.status >= 400 && response.status < 500
        ? JSON.stringify({ detail: upstreamClientErrorDetail(response.status) })
        : response.status >= 500
          ? readServerErrorPayload(response.status, payload)
          : payload
    return new NextResponse(clientPayload, {
      status: response.status,
      headers: {
        ...noStore,
        ...(retryAfter !== null && /^\d{1,6}$/.test(retryAfter.trim())
          ? { "Retry-After": String(Math.min(300, Math.max(1, Number(retryAfter.trim())))) }
          : {}),
        // Deliberately no X-Workbench-Pre-Forward: upstream headers are
        // never copied, so a forwarded response cannot spoof pre-forward.
        "X-Request-Id": requestId,
        "Content-Type": "application/json",
      },
    })
  } catch (error) {
    // Fail closed with a precise, value-free diagnostic. In particular a
    // missing approver token never forwards and never falls back.
    if (error instanceof BackendAbortedBeforeForwardError) {
      // Aborted/expired before forwarding: definitively not persisted.
      return NextResponse.json(
        { detail: error.message },
        { status: 408, headers: { ...noStore, "X-Workbench-Pre-Forward": "aborted-before-forward" } },
      )
    }
    if (error instanceof BackendConfigError) {
      // Pre-forward: never sent upstream, so the browser must keep this
      // config diagnostic instead of synthesising outcome-unknown.
      return NextResponse.json(
        { detail: error.message },
        { status: 503, headers: { ...noStore, "X-Workbench-Pre-Forward": "backend-config" } },
      )
    }
    if (error instanceof BackendOutcomeUnknownError) {
      return NextResponse.json({ detail: error.message }, { status: 504, headers: noStore })
    }
    if (error instanceof BackendTimeoutError) {
      // A mutation timeout is an unknown outcome (the backend may
      // have persisted it); never present it as a safe retry.
      const detail = isMutationMethod(request.method)
        ? "AI Workforce backend timed out; the outcome is unknown — check the persisted state before retrying, do not resubmit blindly"
        : error.message
      return NextResponse.json({ detail }, { status: 504, headers: noStore })
    }
    if (error instanceof BackendUnreachableError) {
      return NextResponse.json({ detail: error.message }, { status: 502, headers: noStore })
    }
    return NextResponse.json(
      { detail: "AI Workforce backend is unavailable" },
      { status: 502, headers: noStore },
    )
  }
}

export const GET = handle
export const POST = handle
export const PUT = handle
export const DELETE = handle
