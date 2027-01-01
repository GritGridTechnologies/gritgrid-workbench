import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
import {
  AuthError, countersignOwnerChange, dbRateLimited, decidePendingUser,
  executeOwnerDemotion, executeOwnerPromotion, initiateOwnerDemotion,
  listOwnerGovernance, listOwners, listPendingUsers,
  listPromotableUsers, promoteUserToOwner, rejectOwnerChange, requireRole,
} from "@/lib/auth-server"
import { clientIp, originAllowed } from "@/lib/auth-flow"

/**
 * Owner queue. Every method is behind requireRole(["OWNER"]) — the
 * session role is read fresh from the DB, so a second owner has
 * exactly the first owner's authority here (either owner executes
 * a cooled-off request; approve/reject also need step-up), and MANAGER/EMPLOYEE/
 * Pending accounts are denied. This route is the ONLY promotion path:
 * there is no email-token, temporary-password or self-service claim
 * to OWNER, and any role/status fields in the request body are
 * ignored (the target role is hard-coded server-side).
 */
export async function GET(request: Request) {
  try {
    const session = await requireRole(["OWNER"])
    const params = new URL(request.url).searchParams
    const cursorAt = params.get("auditCursorAt")
    const cursorId = params.get("auditCursorId")
    const cursor = cursorAt && cursorId && cursorAt.length <= 64 && cursorId.length <= 200
      ? { createdAt: cursorAt, id: cursorId } : null
    const [pending, promotable, owners, governance] = await Promise.all([
      listPendingUsers(),
      listPromotableUsers(),
      listOwners(),
      listOwnerGovernance(session.user, cursor),
    ])
    // actorId is the signed-in owner's own id (already known to
    // them), returned only so the page can hide other-owner
    // countersign controls; server checks remain authoritative.
    return NextResponse.json(
      { pending, promotable, owners, governance, actorId: session.user.id },
      { headers: noStoreHeaders })
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 503
    return NextResponse.json({ detail: "Not available" }, { status, headers: noStoreHeaders })
  }
}

export async function POST(request: Request) {
  if (!originAllowed(request.headers))
    return NextResponse.json({ detail: "Forbidden" }, { status: 403, headers: noStoreHeaders })
  if (await dbRateLimited(`pending-decide:${clientIp(request.headers)}`, 60, 900))
    return NextResponse.json({ detail: "Too many attempts. Try again later." }, { status: 429, headers: noStoreHeaders })
  let session: Awaited<ReturnType<typeof requireRole>>
  try {
    session = await requireRole(["OWNER"])
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 503
    return NextResponse.json({ detail: "Not available" }, { status, headers: noStoreHeaders })
  }
  const body = await request.json().catch(() => ({}))
  const userId = typeof body.userId === "string" ? body.userId : ""
  const OWNER_ACTIONS = [
    "approve", "reject", "promote-owner", "execute-promotion",
    "demote-owner", "execute-demotion", "countersign-owner-change",
    "reject-owner-change",
  ] as const
  const action = (OWNER_ACTIONS as readonly string[]).includes(body.action) ? body.action : null
  const requestId = typeof body.requestId === "string" ? body.requestId : ""
  // Step-up password is forwarded only to the server verifier; it is
  // never logged, stored, or echoed. Body role/status claims ignored.
  const stepUpPassword = typeof body.stepUpPassword === "string" ? body.stepUpPassword : undefined
  if (!action || (userId.length > 200) || (requestId.length > 200))
    return NextResponse.json({ detail: "userId and action are required" }, { status: 400, headers: noStoreHeaders })
  try {
    const result =
      action === "promote-owner" ? await promoteUserToOwner(session.user, userId, stepUpPassword)
      : action === "execute-promotion" ? await executeOwnerPromotion(session.user, userId, requestId, stepUpPassword)
      : action === "demote-owner" ? await initiateOwnerDemotion(session.user, userId, stepUpPassword)
      : action === "execute-demotion" ? await executeOwnerDemotion(session.user, userId, requestId, stepUpPassword)
      : action === "countersign-owner-change" ? await countersignOwnerChange(session.user, requestId, stepUpPassword)
      : action === "reject-owner-change" ? await rejectOwnerChange(session.user, requestId, stepUpPassword)
      : await decidePendingUser(session.user, userId, action, stepUpPassword)
    return NextResponse.json(result, { headers: noStoreHeaders })
  } catch (error) {
    if (error instanceof AuthError)
      return NextResponse.json({ detail: "Not available" }, { status: error.status, headers: noStoreHeaders })
    const message = error instanceof Error ? error.message : "Unable to decide"
    return NextResponse.json({ detail: message }, { status: 400, headers: noStoreHeaders })
  }
}
