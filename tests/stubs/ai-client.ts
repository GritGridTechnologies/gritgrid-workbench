import { routeTestState } from "./route-test-state.ts"

/**
 * Upstream proxy stub: records every invocation so tests can prove the
 * upstream (and its server-side backend credential) is never reached for
 * rejected requests, and returns a canned 200 otherwise.
 */
export const MUTATION_UPSTREAM_TIMEOUT_MS = 60_000
export class BackendConfigError extends Error {
  constructor(message: string) { super(message); this.name = "BackendConfigError" }
}
export class BackendTimeoutError extends Error {
  constructor() { super("AI Workforce backend timed out"); this.name = "BackendTimeoutError" }
}
export class BackendUnreachableError extends Error {
  constructor() { super("AI Workforce backend is unavailable"); this.name = "BackendUnreachableError" }
}

export async function proxyAiRequest(
  path: string,
  init: RequestInit = {},
  tokenKind = "general",
): Promise<Response> {
  routeTestState().upstreamCalls.push({ path, method: init.method ?? "GET", tokenKind })
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })
}
