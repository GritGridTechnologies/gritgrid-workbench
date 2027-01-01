import { NextRequest, NextResponse } from "next/server"
import {
  BackendConfigError,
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
  PROXY_BODY_MAX_BYTES,
  proxyAuthRoles,
  proxyUpstreamTimeoutMs,
  selectBackendTokenKind,
} from "@/lib/workbench-helpers"
import { isAllowedAiMethodPath, isAllowedAiPath } from "@/lib/ceo-centre"

const noStore = { "Cache-Control": "private, no-store, max-age=0" }

async function handle(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  const startedAt = Date.now()
  const requestId = crypto.randomUUID()
  const { path: segments } = await context.params
  const path = segments.map((segment) => encodeURIComponent(segment)).join("/")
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
        { status: 503, headers: noStore },
      )
    }
  }

  try {
    const body = request.method === "GET" ? undefined : await request.text()
    if (body !== undefined && new TextEncoder().encode(body).byteLength > PROXY_BODY_MAX_BYTES) {
      return NextResponse.json(
        { detail: "Request body is too large" },
        { status: 413, headers: noStore },
      )
    }
    const upstreamPath = path === "agents/ceo/tasks" ? `/api/${path}` : `/${path}`
    const response = await proxyAiRequest(
      `${upstreamPath}${request.nextUrl.search}`,
      { method: request.method, body: body || undefined },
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
    return new NextResponse(payload, {
      status: response.status,
      headers: {
        ...noStore,
        // Deliberately no X-Workbench-Pre-Forward: upstream headers are
        // never copied, so a forwarded response cannot spoof pre-forward.
        "X-Request-Id": requestId,
        "Content-Type": response.headers.get("Content-Type") ?? "application/json",
      },
    })
  } catch (error) {
    // Fail closed with a precise, value-free diagnostic. In particular a
    // missing approver token never forwards and never falls back.
    if (error instanceof BackendConfigError) {
      return NextResponse.json({ detail: error.message }, { status: 503, headers: noStore })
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
