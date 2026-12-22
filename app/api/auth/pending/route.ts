import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
function clientKey(request: Request) {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown"
}
import { AuthError, decidePendingUser, listPendingUsers, requireRole } from "@/lib/auth-server"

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
