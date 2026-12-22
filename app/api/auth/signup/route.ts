import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
import { dbRateLimited, signUp } from "@/lib/auth-server"
import { clientIp, originAllowed, validateSignup, SIGNUP_GENERIC_MESSAGE } from "@/lib/auth-flow"

export async function POST(request: Request) {
  if (!originAllowed(request.headers))
    return NextResponse.json({ detail: "Forbidden" }, { status: 403, headers: noStoreHeaders })
  const body = await request.json().catch(() => ({}))
  const name = typeof body.name === "string" ? body.name : ""
  const email = typeof body.email === "string" ? body.email : ""
  const password = typeof body.password === "string" ? body.password : ""
  const invalid = validateSignup(name, email, password)
  if (invalid) return NextResponse.json({ detail: invalid }, { status: 400, headers: noStoreHeaders })
  // DB-backed limits shared across instances; generic response when limited.
  if ((await dbRateLimited(`signup:${clientIp(request.headers)}`, 5, 3600)) ||
      (await dbRateLimited(`signup-email:${email.trim().toLowerCase()}`, 3, 3600))) {
    return NextResponse.json({ detail: SIGNUP_GENERIC_MESSAGE }, { status: 202, headers: noStoreHeaders })
  }
  let challenge: string | undefined
  try {
    challenge = (await signUp(name, email, password)).challenge
  } catch {
    console.error(JSON.stringify({ event: "workbench-signup-failed" }))
  }
  return NextResponse.json({ detail: SIGNUP_GENERIC_MESSAGE, challenge }, { status: 202, headers: noStoreHeaders })
}
