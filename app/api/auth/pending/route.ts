import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
import { AuthError, dbRateLimited, decidePendingUser, listPendingUsers, requireRole } from "@/lib/auth-server"
import { clientIp, originAllowed } from "@/lib/auth-flow"

export async function GET() {
  try {
    await requireRole(["OWNER"])
    return NextResponse.json({ pending: await listPendingUsers() }, { headers: noStoreHeaders })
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
  try {
    await requireRole(["OWNER"])
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 503
    return NextResponse.json({ detail: "Not available" }, { status, headers: noStoreHeaders })
  }
  const body = await request.json().catch(() => ({}))
  const userId = typeof body.userId === "string" ? body.userId : ""
  const action = body.action === "approve" || body.action === "reject" ? body.action : null
  if (!userId || !action)
    return NextResponse.json({ detail: "userId and action are required" }, { status: 400, headers: noStoreHeaders })
  try {
    return NextResponse.json(await decidePendingUser(userId, action), { headers: noStoreHeaders })
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to decide"
    return NextResponse.json({ detail: message }, { status: 400, headers: noStoreHeaders })
  }
}
