import { NextRequest, NextResponse } from "next/server"
import {
  BackendConfigError,
  BackendTimeoutError,
  BackendUnreachableError,
  proxyAiRequest,
} from "@/lib/ai/client"
import { AuthError, requireRole } from "@/lib/auth-server"
import { isApprovalDecisionRequest, selectBackendTokenKind } from "@/lib/workbench-helpers"

const ALLOWED_PATHS = [
  /^health$/,
  /^agents(?:\/[^/]+)?$/,
  /^agents\/ceo\/tasks$/,
  /^workforce\/status$/,
  /^tasks(?:\/[^/]+)?(?:\/execute|\/cancel)?$/,
  /^orchestrator\/run$/,
  /^artifacts$/,
  /^providers$/,
  /^memory(?:\/\d+)?$/,
  /^approvals(?:\/\d+\/(?:approve|reject))?$/,
  /^events$/,
  /^runs$/,
]

function isAllowed(path: string) {
  return ALLOWED_PATHS.some((pattern) => pattern.test(path))
}

const noStore = { "Cache-Control": "private, no-store, max-age=0" }

async function handle(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  const { path: segments } = await context.params
  const path = segments.map((segment) => encodeURIComponent(segment)).join("/")
  if (!isAllowed(path)) {
    return NextResponse.json({ detail: "AI endpoint is not available" }, { status: 404, headers: noStore })
  }

  const decision = isApprovalDecisionRequest(request.method, path)
  if (decision && request.nextUrl.search) {
    // Exact decision routes only: a query string variant is rejected
    // before auth/upstream so it can never select the approver token.
    return NextResponse.json({ detail: "Approval decision route does not accept a query string" }, { status: 400, headers: noStore })
  }
  if (request.method !== "GET") {
    try {
      // B3 owner decision: approval decisions are OWNER-only; MANAGER and
      // EMPLOYEE are rejected here, before any upstream request is made.
      await requireRole(decision ? ["OWNER"] : ["OWNER", "MANAGER"])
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
    const response = await proxyAiRequest(
      `${upstreamPath}${request.nextUrl.search}`,
      { method: request.method, body: body || undefined },
      selectBackendTokenKind(request.method, path),
    )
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
    return new NextResponse(payload, {
      status: response.status,
      headers: {
        ...noStore,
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
