import type { WorkbenchRole } from "../../lib/workbench-helpers.ts"
import { routeTestState } from "./route-test-state.ts"

/**
 * Session/auth stub mirroring lib/auth-server.ts semantics: AuthError
 * carries the HTTP status; requireRole throws 401 with no session and 403
 * for a role outside the allowed list.
 */
export class AuthError extends Error {
  status: 401 | 403
  constructor(message: string, status: 401 | 403) {
    super(message)
    this.name = "AuthError"
    this.status = status
  }
}

export async function requireRole(roles: readonly WorkbenchRole[]) {
  const { sessionRole } = routeTestState()
  if (!sessionRole) throw new AuthError("Authentication required", 401)
  if (!roles.includes(sessionRole)) {
    throw new AuthError("You are not authorized for this action", 403)
  }
  return {
    user: {
      id: "USR-test",
      name: "Test",
      email: "test@example.com",
      role: sessionRole,
      status: "Active" as const,
    },
    expiresAt: "2099-01-01T00:00:00.000Z",
  }
}
