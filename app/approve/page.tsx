"use client"

import * as React from "react"
import { useSearchParams } from "next/navigation"

function ApproveForm() {
  const token = useSearchParams().get("token") ?? ""
  const [busy, setBusy] = React.useState(false)
  const [message, setMessage] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  async function decide() {
    setBusy(true)
    setError(null)
    try {
      const response = await fetch("/api/auth/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      })
      const payload = (await response.json().catch(() => null)) as { status?: string; emailSent?: boolean; detail?: string } | null
      if (!response.ok) throw new Error(payload?.detail ?? "Unable to process this link")
      setMessage((payload?.status === "Active" ? "Account approved." : "Request rejected.") + (payload?.emailSent ? " The user was emailed." : " Email notification FAILED — tell the user directly."))
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to process this link")
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="loginShell">
      <section className="loginPanel">
        <span className="workbenchEyebrow">OWNER DECISION</span>
        <h1>Confirm account decision</h1>
        <p className="loginIntro">Approval links are retired. Sign in as an owner and decide in the pending-approvals queue with your step-up password.</p>
        {error && <div className="loginError" role="alert">{error}</div>}
        {message ? <p className="loginIntro" role="status">{message}</p> : (
          <button className="primaryButton loginButton" disabled={busy || !token} onClick={decide}>
            {busy ? "Applying" : "Confirm decision"}
          </button>
        )}
      </section>
    </main>
  )
}

export default function ApprovePage() {
  return (
    <React.Suspense fallback={null}>
      <ApproveForm />
    </React.Suspense>
  )
}
