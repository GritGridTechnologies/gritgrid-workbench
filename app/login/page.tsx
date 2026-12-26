"use client"

import * as React from "react"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { ArrowRight, Eye, EyeOff, LoaderCircle, LockKeyhole } from "lucide-react"
import { useAuth } from "@/lib/auth"
import { safeNextPath } from "@/lib/workbench-helpers"
import { safeLoginError, validateLogin } from "@/lib/workbench-ui-state"

function statusOf(error: unknown): number | null {
  return error instanceof Error && "status" in error
    ? (error as Error & { status?: number }).status ?? null
    : null
}

function LoginForm() {
  const router = useRouter()
  const { user, loading, login, verifyOtp, resendOtp, changePassword } = useAuth()
  const nextPath = safeNextPath(useSearchParams().get("next"))
  const [email, setEmail] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [showPassword, setShowPassword] = React.useState(false)
  const [attempted, setAttempted] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [challenge, setChallenge] = React.useState<string | null>(null)
  const [code, setCode] = React.useState("")
  const [notice, setNotice] = React.useState<string | null>(null)
  const [resetChallenge, setResetChallenge] = React.useState<string | null>(null)
  const [newPassword, setNewPassword] = React.useState("")
  const validation = validateLogin(email, password, attempted)

  React.useEffect(() => {
    if (!loading && user) router.replace(nextPath)
  }, [loading, nextPath, router, user])

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setAttempted(true)
    if (busy || (resetChallenge ? newPassword.length < 10 : challenge ? code.length !== 6 : !validation.canSubmit)) return
    setBusy(true)
    setError(null)
    try {
      if (resetChallenge) {
        await changePassword(resetChallenge, newPassword)
        setResetChallenge(null); setChallenge(null); setCode(""); setPassword(""); setNewPassword("")
        setNotice("Password changed. Sign in with your new password.")
      } else if (challenge) {
        const result = await verifyOtp(challenge, code)
        if ("passwordChangeRequired" in result) {
          setResetChallenge(result.resetChallenge)
          setNotice("Set your permanent password to finish. The temporary password will stop working.")
        } else {
          router.replace(nextPath)
        }
      } else {
        const result = await login(email.trim(), password)
        setChallenge(result.challenge)
        setNotice("We emailed a 6-digit sign-in code. Enter it to finish signing in.")
      }
    } catch (loginError) {
      setError(safeLoginError(statusOf(loginError)))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="loginShell">
      <section className="loginPanel">
        <div className="loginBrand">
          <div className="workbenchLogo">G</div>
          <div><strong>GritGrid</strong><span>WORKBENCH</span></div>
        </div>
        <div className="loginIcon"><LockKeyhole className="size-5" aria-hidden="true" /></div>
        <span className="workbenchEyebrow">INTERNAL ACCESS</span>
        <h1>Sign in to the Workbench</h1>
        <p className="loginIntro">Use your GritGrid employee account to access the AI Workforce control center.</p>
        {error && <div className="loginError" role="alert">{error}</div>}
        {notice && <p className="loginIntro" role="status">{notice}</p>}
        <form onSubmit={submit} className="loginForm" noValidate>
          {resetChallenge ? (
            <div className="loginField">
              <label htmlFor="login-new-password">New permanent password</label>
              <input id="login-new-password" name="new-password" type="password" autoComplete="new-password" autoFocus required minLength={10} maxLength={72}
                value={newPassword} onChange={(event) => setNewPassword(event.target.value)} />
              <p className="loginFieldError">At least 12 characters, different from the temporary password.</p>
            </div>
          ) : !challenge ? (
            <>
              <div className="loginField">
                <label htmlFor="login-email">Email</label>
                <input id="login-email" name="email" type="email" autoComplete="email" autoFocus required
                  value={email}
                  aria-invalid={validation.emailError ? true : undefined}
                  aria-describedby={validation.emailError ? "login-email-error" : undefined}
                  onChange={(event) => setEmail(event.target.value)} />
                {validation.emailError && <p className="loginFieldError" id="login-email-error" role="alert">{validation.emailError}</p>}
              </div>
              <div className="loginField">
                <label htmlFor="login-password">Password</label>
                <div className="loginPasswordWrap">
                  <input id="login-password" name="password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="current-password" required value={password}
                    aria-invalid={validation.passwordError ? true : undefined}
                    aria-describedby={validation.passwordError ? "login-password-error" : undefined}
                    onChange={(event) => setPassword(event.target.value)} />
                  <button type="button" className="loginPasswordToggle"
                    aria-pressed={showPassword}
                    aria-label={showPassword ? "Hide password" : "Show password"}
                    onClick={() => setShowPassword((shown) => !shown)}>
                    {showPassword ? <EyeOff className="size-4" aria-hidden="true" /> : <Eye className="size-4" aria-hidden="true" />}
                  </button>
                </div>
                {validation.passwordError && <p className="loginFieldError" id="login-password-error" role="alert">{validation.passwordError}</p>}
              </div>
            </>
          ) : (
            <div className="loginField">
              <label htmlFor="login-otp">One-time code</label>
              <input id="login-otp" name="otp" inputMode="numeric" autoComplete="one-time-code"
                pattern="[0-9]{6}" maxLength={6} autoFocus required value={code}
                onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))} />
            </div>
          )}
          <button type="submit" className="primaryButton loginButton"
            disabled={busy || (resetChallenge ? newPassword.length < 10 : challenge ? code.length !== 6 : !validation.canSubmit)}>
            {busy ? <LoaderCircle className="size-4 spin" aria-hidden="true" /> : <ArrowRight className="size-4" aria-hidden="true" />}
            {busy ? "Please wait" : resetChallenge ? "Set password" : challenge ? "Verify code" : "Sign in"}
          </button>
        </form>
        {challenge && !resetChallenge && (
          <button type="button" className="loginIntro" onClick={async () => {
            setError(null)
            try { await resendOtp(challenge); setNotice("A new code was emailed.") }
            catch (resendError) { setError(safeLoginError(statusOf(resendError))) }
          }}>Resend code</button>
        )}
        <p className="loginIntro">New here? <Link href="/signup">Request an account</Link> · <Link href="/forgot-password">Forgot password?</Link></p>
        <small className="loginSecurity">
          Sessions are encrypted, HTTP-only, and expire automatically.{" "}
          <Link href="/dashboard">Continue to the dashboard</Link> — workforce data requires sign-in.
        </small>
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
