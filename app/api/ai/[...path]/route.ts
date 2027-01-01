import { NextRequest, NextResponse } from "next/server"
import {
  BackendConfigError,
  MUTATION_UPSTREAM_TIMEOUT_MS,
  BackendTimeoutError,
  BackendUnreachableError,
  proxyAiRequest,
} from "@/lib/ai/client"
import { AuthError, requireRole } from "@/lib/auth-server"
import { isApprovalDecisionRequest, isWorkflowEventsRequest, proxyAuthRoles, selectBackendTokenKind } from "@/lib/workbench-helpers"
import { isAllowedAiPath } from "@/lib/ceo-centre"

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

  if (path === "orchestrator/techie/run" && request.method !== "POST") {
    // Techie intake is POST-only. Reject other methods before auth/upstream
    // so a GET can never ride the read-role policy into the submit route.
    return NextResponse.json({ detail: "Techie submission requires POST" }, { status: 405, headers: noStore })
  }

  if (path === "orchestrator/catalog" && request.method !== "GET") {
    return NextResponse.json({ detail: "Orchestrator catalog is read-only" }, { status: 405, headers: noStore })
  }

  if (/^orchestrator\/workflows\/[^/]+\/events(?:\/snapshot)?$/.test(path) && !isWorkflowEventsRequest(request.method, path)) {
    // Live Map/Playback events are GET-only; reject other methods before
    // auth/upstream so they can never ride another role policy.
    return NextResponse.json({ detail: "Workflow events are read-only" }, { status: 405, headers: noStore })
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
    const upstreamPath = path === "agents/ceo/tasks" ? `/api/${path}` : `/${path}`
    const longRunning =
      request.method === "POST" && (path === "orchestrator/run" || path === "orchestrator/techie/run" || path === "agents/ceo/tasks")
    const response = await proxyAiRequest(
      `${upstreamPath}${request.nextUrl.search}`,
      { method: request.method, body: body || undefined },
      selectBackendTokenKind(request.method, path),
      longRunning ? MUTATION_UPSTREAM_TIMEOUT_MS : undefined,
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
      return NextResponse.json({ detail: error.message }, { status: 504, headers: noStore })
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
