import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0", "Referrer-Policy": "no-referrer" }
import { dbRateLimited, decideByToken } from "@/lib/auth-server"
import { clientIp, originAllowed } from "@/lib/auth-flow"

/** Bearer approval links are retired (#77): decideByToken always
 * refuses and consumes nothing; decisions are queue + step-up only.
 * POST only, retained so legacy links fail closed with guidance. */
export async function POST(request: Request) {
  if (!originAllowed(request.headers))
    return NextResponse.json({ detail: "Forbidden" }, { status: 403, headers: noStoreHeaders })
  if (await dbRateLimited(`approve:${clientIp(request.headers)}`, 20, 900))
    return NextResponse.json({ detail: "Too many attempts. Try again later." }, { status: 429, headers: noStoreHeaders })
  const body = await request.json().catch(() => ({}))
  const token = typeof body.token === "string" ? body.token : ""
  if (!token) return NextResponse.json({ detail: "Missing approval token." }, { status: 400, headers: noStoreHeaders })
  try {
    return NextResponse.json(await decideByToken(token), { headers: noStoreHeaders })
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to process approval"
    return NextResponse.json({ detail: message }, { status: 400, headers: noStoreHeaders })
  }
}
