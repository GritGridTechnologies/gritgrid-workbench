import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
function clientKey(request: Request) {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown"
}
import { verifyOtpAndLogin } from "@/lib/auth-server"

export async function POST(request: Request) {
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
