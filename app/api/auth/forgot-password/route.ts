import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
import { dbRateLimited, requestPasswordReset } from "@/lib/auth-server"
import { clientIp, originAllowed, FORGOT_PASSWORD_GENERIC_MESSAGE } from "@/lib/auth-flow"

export async function POST(request: Request) {
  if (!originAllowed(request.headers))
    return NextResponse.json({ detail: "Forbidden" }, { status: 403, headers: noStoreHeaders })
  const body = await request.json().catch(() => ({}))
  const email = typeof body.email === "string" ? body.email : ""
  // One generic response for unknown, inactive, malformed, and
  // rate-limited requests alike: no account enumeration.
  try {
    const limited =
      (await dbRateLimited(`forgot:${clientIp(request.headers)}`, 5, 3600)) ||
      (await dbRateLimited(`forgot-email:${email.trim().toLowerCase()}`, 3, 3600))
    if (!limited && email.trim()) await requestPasswordReset(email)
  } catch {
    console.error(JSON.stringify({ event: "workbench-forgot-password-failed" }))
  }
  return NextResponse.json({ detail: FORGOT_PASSWORD_GENERIC_MESSAGE }, { status: 202, headers: noStoreHeaders })
}
