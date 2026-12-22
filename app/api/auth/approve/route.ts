import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
function clientKey(request: Request) {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown"
}
import { decideByToken } from "@/lib/auth-server"

/** POST only, so email link scanners (GET prefetch) cannot consume the token. */
export async function POST(request: Request) {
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
