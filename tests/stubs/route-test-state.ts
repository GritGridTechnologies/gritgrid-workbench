import type { WorkbenchRole } from "../../lib/workbench-helpers.ts"

/** Shared mutable state between ai-proxy-route.test.ts and its module stubs. */
export interface RouteTestState {
  sessionRole: WorkbenchRole | null
  upstreamCalls: Array<{ path: string; method: string; tokenKind: string; timeoutMs?: number }>
  upstreamInits: Array<{ keys: string[]; headers: unknown }>
  upstreamBodies: Array<string | undefined>
  upstreamStatus: number
  upstreamBody?: string
  upstreamHeaders?: Record<string, string>
  upstreamError?: string
  /** Pending-approvals route recording (second-owner tests). */
  promotionCalls?: Array<{ actorId: string; actorRole: string; userId: string; stepUp?: boolean }>
  decideCalls?: Array<{ actorId: string; userId: string; action: string; stepUp: boolean }>
}

const KEY = "__aiProxyRouteTestState"

export function routeTestState(): RouteTestState {
  const holder = globalThis as unknown as Record<string, RouteTestState | undefined>
  holder[KEY] ??= { sessionRole: null, upstreamCalls: [], upstreamInits: [], upstreamBodies: [], upstreamStatus: 200 }
  return holder[KEY]
}
