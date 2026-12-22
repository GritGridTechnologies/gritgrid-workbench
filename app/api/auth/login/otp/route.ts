import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
import { dbRateLimited, verifyOtpAndLogin } from "@/lib/auth-server"
import { clientIp, originAllowed } from "@/lib/auth-flow"

export async function POST(request: Request) {
  if (!originAllowed(request.headers))
    return NextResponse.json({ detail: "Forbidden" }, { status: 403, headers: noStoreHeaders })
  if (await dbRateLimited(`otp-verify:${clientIp(request.headers)}`, 30, 900))
    return NextResponse.json({ detail: "Too many attempts. Try again later." }, { status: 429, headers: noStoreHeaders })
  const body = await request.json().catch(() => ({}))
  const challenge = typeof body.challenge === "string" ? body.challenge : ""
  const code = typeof body.code === "string" ? body.code : ""
  if (!challenge || !/^\d{6}$/.test(code.trim()))
    return NextResponse.json({ detail: "Enter the 6-digit code from your email." }, { status: 400, headers: noStoreHeaders })
  try {
    const session = await verifyOtpAndLogin(challenge, code)
    return NextResponse.json(session, { headers: noStoreHeaders })
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to verify code"
    return NextResponse.json({ detail: message }, { status: 401, headers: noStoreHeaders })
  }
}
