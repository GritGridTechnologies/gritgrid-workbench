import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
import {
  AuthError, dbRateLimited, decidePendingUser, listOwners, listPendingUsers,
  listPromotableUsers, promoteUserToOwner, requireRole,
} from "@/lib/auth-server"
import { clientIp, originAllowed } from "@/lib/auth-flow"

/**
 * Owner queue. Every method is behind requireRole(["OWNER"]) — the
 * session role is read fresh from the DB, so a second owner has
 * exactly the first owner's authority here, and MANAGER/EMPLOYEE/
 * Pending accounts are denied. This route is the ONLY promotion path:
 * there is no email-token, temporary-password or self-service claim
 * to OWNER, and any role/status fields in the request body are
 * ignored (the target role is hard-coded server-side).
 */
export async function GET() {
  try {
    await requireRole(["OWNER"])
    const [pending, promotable, owners] = await Promise.all([
      listPendingUsers(),
      listPromotableUsers(),
      listOwners(),
    ])
    return NextResponse.json({ pending, promotable, owners }, { headers: noStoreHeaders })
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
  const action =
    body.action === "approve" || body.action === "reject" || body.action === "promote-owner"
      ? body.action
      : null
  if (!userId || userId.length > 200 || !action)
    return NextResponse.json({ detail: "userId and action are required" }, { status: 400, headers: noStoreHeaders })
  try {
    const result =
      action === "promote-owner"
        ? await promoteUserToOwner(session.user, userId)
        : await decidePendingUser(userId, action)
    return NextResponse.json(result, { headers: noStoreHeaders })
  } catch (error) {
    if (error instanceof AuthError)
      return NextResponse.json({ detail: "Not available" }, { status: error.status, headers: noStoreHeaders })
    const message = error instanceof Error ? error.message : "Unable to decide"
    return NextResponse.json({ detail: message }, { status: 400, headers: noStoreHeaders })
  }
}
