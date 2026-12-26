import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
import { changePasswordWithResetToken, dbRateLimited } from "@/lib/auth-server"
import { clientIp, isPasswordResetPurpose, originAllowed } from "@/lib/auth-flow"

export async function POST(request: Request) {
  if (!originAllowed(request.headers))
    return NextResponse.json({ detail: "Forbidden" }, { status: 403, headers: noStoreHeaders })
  if (await dbRateLimited(`change-password:${clientIp(request.headers)}`, 20, 900))
    return NextResponse.json({ detail: "Too many attempts. Try again later." }, { status: 429, headers: noStoreHeaders })
  const body = await request.json().catch(() => ({}))
  const resetChallenge = typeof body.resetChallenge === "string" ? body.resetChallenge : ""
  const newPassword = typeof body.newPassword === "string" ? body.newPassword : ""
  // The consuming flow must name its purpose explicitly; the server
  // checks it against the token row's persisted purpose and the
  // current account state, so a client cannot cross purposes by
  // relabelling (state check would still reject).
  const purpose = isPasswordResetPurpose(body.purpose) ? body.purpose : null
  if (!resetChallenge || !newPassword || !purpose)
    return NextResponse.json({ detail: "Enter a new password." }, { status: 400, headers: noStoreHeaders })
  try {
    const result = await changePasswordWithResetToken(resetChallenge, newPassword, purpose)
    return NextResponse.json(result, { headers: noStoreHeaders })
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to change password"
    return NextResponse.json({ detail: message }, { status: 401, headers: noStoreHeaders })
  }
}
