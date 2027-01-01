"use client"

import * as React from "react"

type Pending = { id: string; name: string; email: string; created_at: string }
type Promotable = Pending & { role: string }
type Owner = Pending
type Queue = { pending: Pending[]; promotable: Promotable[]; owners: Owner[] }

export default function PendingPage() {
  const [queue, setQueue] = React.useState<Queue | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [busyId, setBusyId] = React.useState<string | null>(null)

  const load = React.useCallback(async () => {
    const response = await fetch("/api/auth/pending", { cache: "no-store" })
    if (!response.ok) {
      setError(response.status === 401 || response.status === 403 ? "Owner sign-in required." : "Unable to load pending requests.")
      return
    }
    setQueue((await response.json()) as Queue)
  }, [])

  React.useEffect(() => { void load() }, [load])

  async function decide(user: Pending, action: "approve" | "reject" | "promote-owner") {
    if (action === "promote-owner") {
      const confirmed = window.confirm(
        `Grant ${user.name} (${user.email}) full OWNER access? ` +
          "An owner has the same authority as you, including approving accounts and promoting other owners. " +
          "Their existing sessions will be signed out and they will need to sign in again.",
      )
      if (!confirmed) return
    }
    setBusyId(user.id)
    setError(null)
    setNotice(null)
    try {
      const response = await fetch("/api/auth/pending", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: user.id, action }),
      })
      const payload = (await response.json().catch(() => null)) as
        | { detail?: string; promoted?: boolean; alreadyOwner?: boolean; emailSent?: boolean }
        | null
      if (!response.ok) {
        setError(payload?.detail ?? "Unable to decide")
        return
      }
      if (action === "promote-owner") {
        setNotice(
          payload?.alreadyOwner
            ? `${user.email} already has owner access.`
            : `${user.email} now has owner access.` +
                (payload?.emailSent ? " They have been emailed." : " The notification email could not be sent — tell them directly."),
        )
      }
      await load()
    } finally {
      setBusyId(null)
    }
  }

  return (
    <main className="loginShell">
      <section className="loginPanel">
        <span className="workbenchEyebrow">OWNER QUEUE</span>
        <h1>Pending account requests</h1>
        {error && <div className="loginError" role="alert">{error}</div>}
        {notice && <p className="loginIntro" role="status">{notice}</p>}
        {queue === null && !error && <p className="loginIntro">Loading…</p>}

        {queue && queue.owners.length > 0 && (
          <>
            <h2>Owners</h2>
            {queue.owners.map((user) => (
              <p key={user.id} className="loginIntro"><strong>{user.name}</strong> — {user.email} (owner)</p>
            ))}
          </>
        )}

        {queue?.pending.length === 0 && <p className="loginIntro">No pending requests.</p>}
        {queue?.pending.map((user) => (
          <div key={user.id} className="loginForm">
            <p className="loginIntro"><strong>{user.name}</strong> — {user.email}</p>
            <button className="primaryButton loginButton" disabled={busyId === user.id} onClick={() => decide(user, "approve")}>Approve</button>
            <button className="loginIntro" disabled={busyId === user.id} onClick={() => decide(user, "promote-owner")}>Approve as owner</button>
            <button className="loginIntro" disabled={busyId === user.id} onClick={() => decide(user, "reject")}>Reject</button>
          </div>
        ))}

        {queue && queue.promotable.length > 0 && (
          <>
            <h2>Active accounts</h2>
            {queue.promotable.map((user) => (
              <div key={user.id} className="loginForm">
                <p className="loginIntro"><strong>{user.name}</strong> — {user.email} ({user.role.toLowerCase()})</p>
                <button className="loginIntro" disabled={busyId === user.id} onClick={() => decide(user, "promote-owner")}>Promote to owner</button>
              </div>
            ))}
          </>
        )}
      </section>
    </main>
  )
}
