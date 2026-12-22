"use client"

import * as React from "react"

type Pending = { id: string; name: string; email: string; created_at: string }

export default function PendingPage() {
  const [pending, setPending] = React.useState<Pending[] | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  const load = React.useCallback(async () => {
    const response = await fetch("/api/auth/pending", { cache: "no-store" })
    if (!response.ok) {
      setError(response.status === 401 || response.status === 403 ? "Owner sign-in required." : "Unable to load pending requests.")
      return
    }
    const payload = (await response.json()) as { pending: Pending[] }
    setPending(payload.pending)
  }, [])

  React.useEffect(() => { void load() }, [load])

  async function decide(userId: string, action: "approve" | "reject") {
    const response = await fetch("/api/auth/pending", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, action }),
    })
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as { detail?: string } | null
      setError(payload?.detail ?? "Unable to decide")
      return
    }
    await load()
  }

  return (
    <main className="loginShell">
      <section className="loginPanel">
        <span className="workbenchEyebrow">OWNER QUEUE</span>
        <h1>Pending account requests</h1>
        {error && <div className="loginError" role="alert">{error}</div>}
        {pending === null && !error && <p className="loginIntro">Loading…</p>}
        {pending?.length === 0 && <p className="loginIntro">No pending requests.</p>}
        {pending?.map((user) => (
          <div key={user.id} className="loginForm">
            <p className="loginIntro"><strong>{user.name}</strong> — {user.email}</p>
            <button className="primaryButton loginButton" onClick={() => decide(user.id, "approve")}>Approve</button>
            <button className="loginIntro" onClick={() => decide(user.id, "reject")}>Reject</button>
          </div>
        ))}
      </section>
    </main>
  )
}
