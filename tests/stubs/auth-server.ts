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

/** Pending-approvals route stubs: record calls, never decide/promote
 *  for real. Route tests assert these are NOT called for non-owners. */
export async function dbRateLimited() {
  return false
}

export async function listPendingUsers() {
  return [{ id: "USR-pending", name: "Pending", email: "pending@example.com", created_at: "2027-01-01T00:00:00.000Z" }]
}

export async function listPromotableUsers() {
  return [{ id: "USR-manager", name: "Manager", email: "manager@example.com", role: "MANAGER", created_at: "2027-01-01T00:00:00.000Z" }]
}

export async function listOwners() {
  return [{ id: "USR-test", name: "Test", email: "test@example.com", created_at: "2027-01-01T00:00:00.000Z" }]
}

export async function decidePendingUser(
  actor: { id: string; role: string }, userId: string,
  action: "approve" | "reject", stepUpPassword?: unknown,
) {
  const state = routeTestState()
  state.decideCalls ??= []
  state.decideCalls.push({
    actorId: actor.id, userId, action,
    stepUp: typeof stepUpPassword === "string" && stepUpPassword.length > 0,
  })
  return { status: action === "approve" ? "Active" : "Rejected", emailSent: true }
}

export async function promoteUserToOwner(
  actor: { id: string; role: string },
  userId: string,
  stepUpPassword?: unknown,
) {
  const state = routeTestState()
  state.promotionCalls ??= []
  state.promotionCalls.push({
    actorId: actor.id, actorRole: actor.role, userId,
    stepUp: typeof stepUpPassword === "string" && stepUpPassword.length > 0,
  })
  return { requestId: "REQ-test", kind: "promote", status: "pending", notBefore: null, expiresAt: null, emailRecipients: 2, emailsSent: 2 }
}
export async function executeOwnerPromotion() { return { promoted: true, role: "OWNER" } }
export async function initiateOwnerDemotion() { return { status: "pending", kind: "demote" } }
export async function executeOwnerDemotion() { return { demoted: true, role: "MANAGER" } }
export async function countersignOwnerChange() { return { status: "countersigned" } }
export async function rejectOwnerChange() { return { status: "rejected" } }
export async function listOwnerGovernance() { return { requests: [], audit: [], nextCursor: null } }
