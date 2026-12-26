"use client"

import * as React from "react"
import Link from "next/link"
import { ArrowRight, KeyRound, LoaderCircle } from "lucide-react"

export default function ForgotPasswordPage() {
  const [email, setEmail] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [done, setDone] = React.useState<string | null>(null)

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    try {
      const response = await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      })
      const payload = (await response.json().catch(() => null)) as { detail?: string } | null
      setDone(payload?.detail ?? "If an active account exists for that email, a password-reset link has been sent.")
    } catch {
      setDone("If an active account exists for that email, a password-reset link has been sent.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="loginShell">
      <section className="loginPanel">
        <div className="loginBrand"><div className="workbenchLogo">G</div><div><strong>GritGrid</strong><span>WORKBENCH</span></div></div>
        <div className="loginIcon"><KeyRound className="size-5" aria-hidden="true" /></div>
        <span className="workbenchEyebrow">ACCOUNT RECOVERY</span>
        <h1>Forgot your password?</h1>
        <p className="loginIntro">Enter the email for your approved Workbench account. We will email a single-use reset link that expires in 15 minutes. New accounts still need owner approval via <Link href="/signup">Request an account</Link>.</p>
        {done ? (
          <>
            <p className="loginIntro" role="status">{done}</p>
            <p className="loginIntro"><Link href="/login">Back to sign in</Link></p>
          </>
        ) : (
          <form onSubmit={submit} className="loginForm">
            <div className="loginField">
              <label htmlFor="forgot-email">Email</label>
              <input id="forgot-email" type="email" autoComplete="email" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <button type="submit" className="primaryButton loginButton" disabled={busy || !email.trim()}>
              {busy ? <LoaderCircle className="size-4 spin" aria-hidden="true" /> : <ArrowRight className="size-4" aria-hidden="true" />}
              {busy ? "Please wait" : "Email reset link"}
            </button>
          </form>
        )}
      </section>
    </main>
  )
}
