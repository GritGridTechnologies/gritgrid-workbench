import { routeTestState } from "./route-test-state.ts"

/**
 * Upstream proxy stub: records every invocation so tests can prove the
 * upstream (and its server-side backend credential) is never reached for
 * rejected requests, and returns a canned 200 otherwise.
 */
export const MUTATION_UPSTREAM_TIMEOUT_MS = 60_000
export class BackendAbortedBeforeForwardError extends Error {
  constructor(message = "Request was aborted before forwarding") {
    super(message); this.name = "BackendAbortedBeforeForwardError"
  }
}
export class BackendConfigError extends Error {
  constructor(message: string) { super(message); this.name = "BackendConfigError" }
}
export class BackendTimeoutError extends Error {
  constructor() { super("AI Workforce backend timed out"); this.name = "BackendTimeoutError" }
}
export class BackendUnreachableError extends Error {
  constructor() { super("AI Workforce backend is unavailable"); this.name = "BackendUnreachableError" }
}
export class BackendOutcomeUnknownError extends Error {
  constructor() {
    super("AI Workforce backend outcome is unknown — check the persisted state before retrying, do not resubmit blindly")
    this.name = "BackendOutcomeUnknownError"
  }
}

export async function proxyAiRequest(
  path: string,
  init: RequestInit = {},
  tokenKind = "general",
  timeoutMs?: number,
): Promise<Response> {
  const state = routeTestState()
  state.upstreamCalls.push({ path, method: init.method ?? "GET", tokenKind, timeoutMs })
  state.upstreamInits.push({ keys: Object.keys(init).sort(), headers: init.headers })
  state.upstreamBodies.push(typeof init.body === "string" ? init.body : undefined)
  if (state.upstreamError === "outcome-unknown") throw new BackendOutcomeUnknownError()
  if (state.upstreamError === "aborted-before-forward") throw new BackendAbortedBeforeForwardError()
  if (state.upstreamError === "config") throw new BackendConfigError("GRITGRID_AI_API_TOKEN is not configured; protected backend requests are unavailable")
  if (state.upstreamStatus === 204 || state.upstreamStatus === 205 || state.upstreamStatus === 304) {
    return new Response(null, { status: state.upstreamStatus, headers: state.upstreamHeaders ?? {} })
  }
  return new Response(state.upstreamBody ?? JSON.stringify({ ok: state.upstreamStatus < 400 }), {
    status: state.upstreamStatus,
    headers: state.upstreamHeaders ?? { "Content-Type": "application/json" },
  })
}
