import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
import { dbRateLimited, resendSignupOtp } from "@/lib/auth-server"
import { clientIp, originAllowed } from "@/lib/auth-flow"

export async function POST(request: Request) {
  if (!originAllowed(request.headers))
    return NextResponse.json({ detail: "Forbidden" }, { status: 403, headers: noStoreHeaders })
  if (await dbRateLimited(`signup-resend:${clientIp(request.headers)}`, 10, 3600))
    return NextResponse.json({ detail: "Too many attempts. Try again later." }, { status: 429, headers: noStoreHeaders })
  const body = await request.json().catch(() => ({}))
  const challenge = typeof body.challenge === "string" ? body.challenge : ""
  if (!challenge)
    return NextResponse.json({ detail: "Sign up again to get a new code." }, { status: 400, headers: noStoreHeaders })
  try {
    await resendSignupOtp(challenge)
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not resend the code."
    return NextResponse.json({ detail: message }, { status: 400, headers: noStoreHeaders })
  }
  return NextResponse.json({ detail: "A new verification code has been emailed." }, { status: 200, headers: noStoreHeaders })
}
