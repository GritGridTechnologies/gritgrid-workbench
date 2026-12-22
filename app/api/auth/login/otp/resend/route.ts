import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
function clientKey(request: Request) {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown"
}
import { resendOtp } from "@/lib/auth-server"

export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}))
  const challenge = typeof body.challenge === "string" ? body.challenge : ""
  if (!challenge) return NextResponse.json({ detail: "Sign in again." }, { status: 400, headers: noStoreHeaders })
  try {
    return NextResponse.json(await resendOtp(challenge), { headers: noStoreHeaders })
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to resend code"
    return NextResponse.json({ detail: message }, { status: 429, headers: noStoreHeaders })
  }
}
