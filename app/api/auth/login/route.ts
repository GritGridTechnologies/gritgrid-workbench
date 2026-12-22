import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
import { beginLogin, dbRateLimited } from "@/lib/auth-server"
import { clientIp, originAllowed } from "@/lib/auth-flow"

export async function POST(request: Request) {
  if (!originAllowed(request.headers))
    return NextResponse.json({ detail: "Forbidden" }, { status: 403, headers: noStoreHeaders })
  const body = await request.json().catch(() => ({}))
  const email = typeof body.email === "string" ? body.email : ""
  const password = typeof body.password === "string" ? body.password : ""
  if (!email || !password)
    return NextResponse.json({ detail: "Email and password are required" }, { status: 400, headers: noStoreHeaders })
  const ip = clientIp(request.headers)
  if ((await dbRateLimited(`login-ip:${ip}`, 30, 900)) ||
      (await dbRateLimited(`login:${ip}:${email.trim().toLowerCase()}`, 10, 900)) ||
      (await dbRateLimited(`login-email:${email.trim().toLowerCase()}`, 20, 900)))
    return NextResponse.json({ detail: "Too many attempts. Try again later." }, { status: 429, headers: noStoreHeaders })
  try {
    const result = await beginLogin(email, password)
    return NextResponse.json(result, { headers: noStoreHeaders })
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to sign in"
    const status = message === "Invalid email or password" ? 401 : 503
    return NextResponse.json({ detail: message }, { status, headers: noStoreHeaders })
  }
}
