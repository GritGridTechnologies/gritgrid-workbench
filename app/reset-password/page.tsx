"use client"

import * as React from "react"
import Link from "next/link"
import { ArrowRight, KeyRound, LoaderCircle } from "lucide-react"

export default function ResetPasswordPage() {
  const [token, setToken] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [done, setDone] = React.useState(false)

  React.useEffect(() => {
    // Token arrives in the fragment, never in a server request line.
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ""))
    setToken(params.get("token") ?? "")
    window.history.replaceState(null, "", window.location.pathname)
  }, [])

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !token || password.length < 10) return
    setBusy(true)
    setError(null)
    try {
      const response = await fetch("/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resetChallenge: token, newPassword: password, purpose: "FORGOT_PASSWORD" }),
      })
      const payload = (await response.json().catch(() => null)) as { detail?: string } | null
      if (!response.ok) throw new Error(payload?.detail ?? "Unable to reset password.")
      setDone(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to reset password.")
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
        <h1>Set a new password</h1>
        {done ? (
          <>
            <p className="loginIntro" role="status">Password changed. All existing sessions were signed out. Sign in with your new password; a one-time code will be emailed.</p>
            <p className="loginIntro"><Link href="/login">Sign in</Link></p>
          </>
        ) : !token ? (
          <p className="loginIntro">This reset link is incomplete or expired. <Link href="/forgot-password">Request a new link</Link>.</p>
        ) : (
          <form onSubmit={submit} className="loginForm">
            {error && <div className="loginError" role="alert">{error}</div>}
            <div className="loginField">
              <label htmlFor="reset-password">New password</label>
              <input id="reset-password" type="password" autoComplete="new-password" required autoFocus minLength={10} maxLength={72} value={password} onChange={(e) => setPassword(e.target.value)} />
              <p className="loginFieldError">At least 12 characters, different from your current password.</p>
            </div>
            <button type="submit" className="primaryButton loginButton" disabled={busy || password.length < 10}>
              {busy ? <LoaderCircle className="size-4 spin" aria-hidden="true" /> : <ArrowRight className="size-4" aria-hidden="true" />}
              {busy ? "Please wait" : "Set new password"}
            </button>
          </form>
        )}
      </section>
    </main>
  )
}
