import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
import { dbRateLimited, verifySignupOtp } from "@/lib/auth-server"
import { clientIp, originAllowed, SIGNUP_VERIFIED_MESSAGE } from "@/lib/auth-flow"

export async function POST(request: Request) {
  if (!originAllowed(request.headers))
    return NextResponse.json({ detail: "Forbidden" }, { status: 403, headers: noStoreHeaders })
  if (await dbRateLimited(`signup-verify:${clientIp(request.headers)}`, 20, 3600))
    return NextResponse.json({ detail: "Too many attempts. Try again later." }, { status: 429, headers: noStoreHeaders })
  const body = await request.json().catch(() => ({}))
  const challenge = typeof body.challenge === "string" ? body.challenge : ""
  const code = typeof body.code === "string" ? body.code : ""
  if (!challenge || !/^\d{6}$/.test(code.trim()))
    return NextResponse.json({ detail: "Enter the 6-digit code from your email." }, { status: 400, headers: noStoreHeaders })
  try {
    await verifySignupOtp(challenge, code)
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid or expired code."
    return NextResponse.json({ detail: message }, { status: 400, headers: noStoreHeaders })
  }
  // No session is issued: account is PENDING_APPROVAL until owner approves.
  return NextResponse.json({ detail: SIGNUP_VERIFIED_MESSAGE, status: "Pending" }, { status: 200, headers: noStoreHeaders })
}
