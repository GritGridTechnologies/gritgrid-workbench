import type { WorkbenchRole } from "../../lib/workbench-helpers.ts"

/** Shared mutable state between ai-proxy-route.test.ts and its module stubs. */
export interface RouteTestState {
  sessionRole: WorkbenchRole | null
  upstreamCalls: Array<{ path: string; method: string; tokenKind: string }>
}

const KEY = "__aiProxyRouteTestState"

export function routeTestState(): RouteTestState {
  const holder = globalThis as unknown as Record<string, RouteTestState | undefined>
  holder[KEY] ??= { sessionRole: null, upstreamCalls: [] }
  return holder[KEY]
}
