import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
function clientKey(request: Request) {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown"
}
import { beginLogin } from "@/lib/auth-server"
import { rateLimited } from "@/lib/auth-flow"

export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}))
  const email = typeof body.email === "string" ? body.email : ""
  const password = typeof body.password === "string" ? body.password : ""
  if (!email || !password)
    return NextResponse.json({ detail: "Email and password are required" }, { status: 400, headers: noStoreHeaders })
  if (rateLimited(`login:${clientKey(request)}:${email.trim().toLowerCase()}`, 10, 15 * 60 * 1000))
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
