import { NextResponse } from "next/server"
export const dynamic = "force-dynamic"
export const revalidate = 0
const noStoreHeaders = { "Cache-Control": "private, no-store, max-age=0" }
function clientKey(request: Request) {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown"
}
import { signUp } from "@/lib/auth-server"
import { rateLimited, validateSignup, SIGNUP_GENERIC_MESSAGE } from "@/lib/auth-flow"

export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}))
  const name = typeof body.name === "string" ? body.name : ""
  const email = typeof body.email === "string" ? body.email : ""
  const password = typeof body.password === "string" ? body.password : ""
  const invalid = validateSignup(name, email, password)
  if (invalid) return NextResponse.json({ detail: invalid }, { status: 400, headers: noStoreHeaders })
  if (rateLimited(`signup:${clientKey(request)}`, 5, 60 * 60 * 1000) ||
      rateLimited(`signup-email:${email.trim().toLowerCase()}`, 3, 60 * 60 * 1000)) {
    return NextResponse.json({ detail: SIGNUP_GENERIC_MESSAGE }, { status: 202, headers: noStoreHeaders })
  }
  try {
    await signUp(name, email, password)
  } catch (error) {
    console.error("[workbench-auth] signup failed:", error instanceof Error ? error.message : "unknown")
  }
  // Always generic: never reveal whether the email already exists.
  return NextResponse.json({ detail: SIGNUP_GENERIC_MESSAGE }, { status: 202, headers: noStoreHeaders })
}
