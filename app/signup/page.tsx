"use client"

import * as React from "react"
import { ArrowRight, LoaderCircle, UserPlus } from "lucide-react"

export default function SignupPage() {
  const [name, setName] = React.useState("")
  const [email, setEmail] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [done, setDone] = React.useState<string | null>(null)

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const response = await fetch("/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, email, password }),
      })
      const payload = (await response.json().catch(() => null)) as { detail?: string } | null
      if (!response.ok) throw new Error(payload?.detail ?? "Unable to submit request")
      setDone(payload?.detail ?? "Request received.")
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to submit request")
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="loginShell">
      <section className="loginPanel">
        <div className="loginBrand"><div className="workbenchLogo">G</div><div><strong>GritGrid</strong><span>WORKBENCH</span></div></div>
        <div className="loginIcon"><UserPlus className="size-5" /></div>
        <span className="workbenchEyebrow">REQUEST ACCESS</span>
        <h1>Create your account</h1>
        <p className="loginIntro">The owner reviews every request. You can sign in only after approval, using the email and password you set here.</p>
        {error && <div className="loginError" role="alert">{error}</div>}
        {done ? (
          <>
            <p className="loginIntro" role="status">{done}</p>
            <p className="loginIntro"><a href="/login">Back to sign in</a></p>
          </>
        ) : (
          <form onSubmit={submit} className="loginForm">
            <label>Name<input autoComplete="name" required value={name} onChange={(e) => setName(e.target.value)} /></label>
            <label>Email<input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
            <label>Password<input type="password" autoComplete="new-password" required minLength={10} value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            <button className="primaryButton loginButton" disabled={busy}>{busy ? <LoaderCircle className="size-4 spin" /> : <ArrowRight className="size-4" />}{busy ? "Submitting" : "Request account"}</button>
          </form>
        )}
        <p className="loginIntro">Already approved? <a href="/login">Sign in</a></p>
      </section>
    </main>
  )
}
