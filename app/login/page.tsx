"use client"

import * as React from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { ArrowRight, LoaderCircle, LockKeyhole } from "lucide-react"
import { useAuth } from "@/lib/auth"
import { safeNextPath } from "@/lib/workbench-helpers"

function LoginForm() {
  const router = useRouter()
  const { user, loading, login, verifyOtp, resendOtp } = useAuth()
  const nextPath = safeNextPath(useSearchParams().get("next"))
  const [email, setEmail] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [challenge, setChallenge] = React.useState<string | null>(null)
  const [code, setCode] = React.useState("")
  const [notice, setNotice] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!loading && user) router.replace(nextPath)
  }, [loading, nextPath, router, user])

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      if (challenge) {
        await verifyOtp(challenge, code)
        router.replace(nextPath)
      } else {
        const result = await login(email, password)
        setChallenge(result.challenge)
        setNotice("We emailed a 6-digit sign-in code. Enter it to finish signing in.")
      }
    } catch (loginError) {
      setError(loginError instanceof Error ? loginError.message : "Unable to sign in")
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="loginShell">
      <section className="loginPanel">
        <div className="loginBrand"><div className="workbenchLogo">G</div><div><strong>GritGrid</strong><span>WORKBENCH</span></div></div>
        <div className="loginIcon"><LockKeyhole className="size-5" /></div>
        <span className="workbenchEyebrow">INTERNAL ACCESS</span>
        <h1>Sign in to the Workbench</h1>
        <p className="loginIntro">Use your GritGrid employee account to access the AI Workforce control center.</p>
        {error && <div className="loginError" role="alert">{error}</div>}
        {notice && <p className="loginIntro" role="status">{notice}</p>}
        <form onSubmit={submit} className="loginForm">
          {!challenge ? (
            <>
              <label>Email<input type="email" autoComplete="email" required value={email} onChange={(event) => setEmail(event.target.value)} /></label>
              <label>Password<input type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} /></label>
            </>
          ) : (
            <label>One-time code<input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))} /></label>
          )}
          <button className="primaryButton loginButton" disabled={busy}>{busy ? <LoaderCircle className="size-4 spin" /> : <ArrowRight className="size-4" />}{busy ? "Please wait" : challenge ? "Verify code" : "Sign in"}</button>
        </form>
        {challenge && (
          <button type="button" className="loginIntro" onClick={async () => {
            setError(null)
            try { await resendOtp(challenge); setNotice("A new code was emailed.") }
            catch (e) { setError(e instanceof Error ? e.message : "Unable to resend code") }
          }}>Resend code</button>
        )}
        <p className="loginIntro">New here? <a href="/signup">Request an account</a></p>
        <small className="loginSecurity">Sessions are encrypted, HTTP-only, and expire automatically.</small>
      </section>
    </main>
  )
}
export default function LoginPage() {
  return (
    <React.Suspense fallback={null}>
      <LoginForm />
    </React.Suspense>
  )
}
