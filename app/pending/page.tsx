"use client"

import * as React from "react"
import {
  canCountersign,
  canExecute,
  canReject,
  executeActionFor,
  formatDateTime,
  governanceNotice,
  isExpired,
  isLiveRequest,
  requestKindLabel,
  requestPhaseLabel,
  type GovernanceAction,
  type GovernanceAuditEntry,
  type GovernancePayload,
  type GovernanceRequest,
} from "@/lib/owner-governance-ui"

type Pending = { id: string; name: string; email: string; created_at: string }
type Promotable = Pending & { role: string }
type Owner = Pending
type Queue = {
  pending: Pending[]
  promotable: Promotable[]
  owners: Owner[]
  governance?: {
    requests: GovernanceRequest[]
    audit: GovernanceAuditEntry[]
    nextCursor?: { createdAt: string; id: string } | null
  } | null
  actorId?: string | null
}

type DecidePayload = { detail?: string; status?: string; emailSent?: boolean }

export default function PendingPage() {
  const [queue, setQueue] = React.useState<Queue | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [busyKey, setBusyKey] = React.useState<string | null>(null)
  // Step-up password lives only in this state for a single owner-change
  // attempt: never persisted, never logged, cleared after every attempt.
  const [stepUpPassword, setStepUpPassword] = React.useState("")
  const [now, setNow] = React.useState(() => Date.now())
  const stepUpRef = React.useRef<HTMLInputElement | null>(null)

  const load = React.useCallback(async () => {
    try {
      const response = await fetch("/api/auth/pending", { cache: "no-store" })
      if (!response.ok) {
        // Do not keep acting on a stale queue once owner access is gone
        // (for example after executing your own demotion).
        if (response.status === 401 || response.status === 403) setQueue(null)
        setError(
          response.status === 401 || response.status === 403
            ? "Owner sign-in required."
            : "Unable to load pending requests.",
        )
        return
      }
      setQueue((await response.json()) as Queue)
      setError(null)
      setNow(Date.now())
    } catch {
      setError("Unable to load pending requests. Check your connection and refresh.")
    }
  }, [])

  React.useEffect(() => { void load() }, [load])

  // Re-evaluate cooling-off/expiry labels without a manual reload.
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  const people = React.useMemo(() => {
    const map = new Map<string, Pending>()
    for (const user of [
      ...(queue?.owners ?? []),
      ...(queue?.promotable ?? []),
      ...(queue?.pending ?? []),
    ]) map.set(user.id, user)
    return map
  }, [queue])

  const labelFor = React.useCallback(
    (id: string | null | undefined) => {
      if (!id) return "an unknown account"
      const user = people.get(id)
      return user ? `${user.name} (${user.email})` : `account ${id}`
    },
    [people],
  )

  const requests = queue?.governance?.requests ?? []
  const audit = queue?.governance?.audit ?? []
  const governanceAvailable = Boolean(queue?.governance)
  const busy = busyKey !== null
  const stepUpMissing = stepUpPassword.length === 0
  const governanceDisabled = busy || stepUpMissing

  const livePromotions = requests.filter(
    (request) =>
      request.kind === "promote" && isLiveRequest(request) && !isExpired(request, now),
  ).length
  // Server cap: at most two owners, counting live promotion requests.
  const promotionBlocked =
    queue !== null && queue.owners.length + livePromotions >= 2
  const liveRequestFor = (kind: string, targetId: string) =>
    requests.some(
      (request) =>
        request.kind === kind &&
        request.target_id === targetId &&
        isLiveRequest(request),
    )

  function refusalMessage(status: number, payload: GovernancePayload | null): string {
    if (payload?.detail && payload.detail !== "Not available") return payload.detail
    if (status === 401 || status === 403)
      return (
        "The server refused this owner change. Check your step-up password and " +
        "that you are the eligible owner for this step (execution is by the " +
        "either owner with step-up; countersigning must be by the owner who did not " +
        "initiate), then refresh and try again."
      )
    return "The server could not complete this owner change. Refresh before retrying."
  }

  async function decidePending(user: Pending, action: "approve" | "reject") {
    if (stepUpMissing) {
      setError("Enter your step-up password first — approving or rejecting also requires it.")
      stepUpRef.current?.focus()
      return
    }
    setBusyKey(`pending:${user.id}`)
    setError(null)
    setNotice(null)
    try {
      const response = await fetch("/api/auth/pending", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: user.id, action, stepUpPassword }),
      })
      const payload = (await response.json().catch(() => null)) as DecidePayload | null
      if (!response.ok) {
        setError(payload?.detail ?? "Unable to decide")
        return
      }
      const mail =
        payload?.emailSent === true
          ? " They have been emailed."
          : payload?.emailSent === false
            ? " The notification email could not be sent — tell them directly."
            : ""
      setNotice(
        action === "approve"
          ? `${user.email} is now an active account, without owner access. ` +
              `Promotion to owner can be initiated from Active accounts below.${mail}`
          : `${user.email} has been rejected.${mail}`,
      )
      await load()
    } catch {
      setError(
        "The decision may or may not have been recorded. Refresh before retrying.",
      )
    } finally {
      setStepUpPassword("")
      setBusyKey(null)
    }
  }

  async function governance(
    action: GovernanceAction,
    options: {
      userId?: string
      requestId?: string
      targetLabel: string
      confirmText: string
    },
  ) {
    if (stepUpMissing) {
      setError("Enter your step-up password before an owner change.")
      stepUpRef.current?.focus()
      return
    }
    if (!window.confirm(options.confirmText)) return
    setBusyKey(`governance:${options.requestId ?? options.userId ?? action}`)
    setError(null)
    setNotice(null)
    try {
      const response = await fetch("/api/auth/pending", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          userId: options.userId,
          requestId: options.requestId,
          stepUpPassword,
        }),
      })
      const payload = (await response.json().catch(() => null)) as
        | GovernancePayload
        | null
      if (!response.ok) {
        setError(refusalMessage(response.status, payload))
        return
      }
      setNotice(governanceNotice(action, payload, options.targetLabel))
      await load()
    } catch {
      setError(
        "The owner change may or may not have been recorded. Refresh and check " +
          "the owner-change requests below before retrying.",
      )
    } finally {
      // Cleared after every attempt, success or failure, so each step
      // needs a fresh step-up entry.
      setStepUpPassword("")
      setBusyKey(null)
    }
  }

  return (
    <main className="loginShell">
      <section className="loginPanel" style={{ width: "min(100%, 760px)" }}>
        <span className="workbenchEyebrow">OWNER QUEUE</span>
        <h1>Pending account requests</h1>
        <p className="loginIntro">
          Owner changes are two-phase: initiating a promotion or demotion does
          not change anyone&apos;s role. There is a 24-hour cooling-off period,
          a demotion must also be countersigned by the owner who did not
          initiate it, and either owner can execute afterwards.
          Any owner may reject a live request before execution.
        </p>
        {error && <div className="loginError" role="alert">{error}</div>}
        {notice && <p className="loginIntro" role="status">{notice}</p>}
        {queue === null && !error && <p className="loginIntro">Loading…</p>}
        <button
          type="button"
          className="outlineButton"
          disabled={busy}
          onClick={() => void load()}
        >
          Refresh
        </button>

        {queue && (
          <div className="loginForm" style={{ marginTop: 20 }}>
            <label htmlFor="step-up-password">
              Step-up password (required for every owner change)
            </label>
            <input
              id="step-up-password"
              ref={stepUpRef}
              type="password"
              autoComplete="current-password"
              value={stepUpPassword}
              onChange={(event) => setStepUpPassword(event.target.value)}
              aria-describedby="step-up-hint"
            />
            <p id="step-up-hint" className="loginIntro">
              Re-enter your own owner password to authorise one owner-change
              step. It is sent only to the server verifier, never stored, and
              cleared after each attempt — enter it again for the next step.
              Approving or rejecting a pending account also requires it;
              either owner may decide, identically.
            </p>
          </div>
        )}

        {queue && queue.owners.length > 0 && (
          <>
            <h2>Owners</h2>
            {queue.owners.map((user) => {
              const lastOwner = queue.owners.length < 2
              const alreadyLive = liveRequestFor("demote", user.id)
              return (
                <div key={user.id} className="loginForm">
                  <p className="loginIntro">
                    <strong>{user.name}</strong> — {user.email} (owner)
                  </p>
                  <button
                    type="button"
                    className="outlineButton"
                    disabled={governanceDisabled || lastOwner || alreadyLive}
                    title={
                      stepUpMissing
                        ? "Enter your step-up password first"
                        : undefined
                    }
                    onClick={() =>
                      void governance("demote-owner", {
                        userId: user.id,
                        targetLabel: labelFor(user.id),
                        confirmText:
                          `Initiate demotion of ${user.name} (${user.email}) from ` +
                          "OWNER to MANAGER? This does not demote them yet: the " +
                          "owner who did not initiate must countersign, 24 hours " +
                          "must pass, and you must then execute it. Any owner " +
                          "may reject it before execution.",
                      })
                    }
                  >
                    Initiate demotion to manager
                  </button>
                  {lastOwner && (
                    <p className="loginIntro">
                      The last owner cannot be demoted.
                    </p>
                  )}
                  {!lastOwner && alreadyLive && (
                    <p className="loginIntro">
                      A demotion request for this owner is already live below.
                    </p>
                  )}
                </div>
              )
            })}
          </>
        )}

        {queue && <h2>Pending requests</h2>}
        {queue?.pending.length === 0 && (
          <p className="loginIntro">No pending requests.</p>
        )}
        {queue && queue.pending.length > 0 && (
          <p className="loginIntro">
            Pending accounts cannot be promoted to owner directly. Approve the
            account first; once it is active, promotion can be initiated from
            Active accounts below.
          </p>
        )}
        {queue?.pending.map((user) => (
          <div key={user.id} className="loginForm">
            <p className="loginIntro">
              <strong>{user.name}</strong> — {user.email}
            </p>
            <button
              type="button"
              className="primaryButton loginButton"
              disabled={busy || stepUpMissing}
              onClick={() => void decidePending(user, "approve")}
            >
              Approve
            </button>
            <button
              type="button"
              className="outlineButton"
              disabled={busy || stepUpMissing}
              onClick={() => void decidePending(user, "reject")}
            >
              Reject
            </button>
          </div>
        ))}

        {queue && (
          <>
            <h2>Active accounts</h2>
            {queue.promotable.length === 0 && (
              <p className="loginIntro">No active non-owner accounts.</p>
            )}
            {promotionBlocked && queue.promotable.length > 0 && (
              <p className="loginIntro">
                Promotion is unavailable while there are already two owners or
                a live promotion request counts toward the two-owner cap.
              </p>
            )}
            {queue.promotable.map((user) => {
              const alreadyLive = liveRequestFor("promote", user.id)
              return (
                <div key={user.id} className="loginForm">
                  <p className="loginIntro">
                    <strong>{user.name}</strong> — {user.email} (
                    {user.role.toLowerCase()})
                  </p>
                  <button
                    type="button"
                    className="outlineButton"
                    disabled={governanceDisabled || promotionBlocked || alreadyLive}
                    title={
                      stepUpMissing
                        ? "Enter your step-up password first"
                        : undefined
                    }
                    onClick={() =>
                      void governance("promote-owner", {
                        userId: user.id,
                        targetLabel: labelFor(user.id),
                        confirmText:
                          `Initiate promotion of ${user.name} (${user.email}) to ` +
                          "full OWNER? This does not grant access yet: after a " +
                          "24-hour cooling-off period you must execute it, and " +
                          "any owner may reject it in the meantime. An owner " +
                          "has the same authority as you, including approving " +
                          "accounts and initiating owner changes.",
                      })
                    }
                  >
                    Initiate promotion to owner
                  </button>
                  {alreadyLive && (
                    <p className="loginIntro">
                      A promotion request for this account is already live below.
                    </p>
                  )}
                </div>
              )
            })}
          </>
        )}

        {queue && (
          <>
            <h2>Owner-change requests</h2>
            {!governanceAvailable && (
              <p className="loginIntro">
                Owner-change requests were not returned by the server, so none
                can be shown or acted on here. Refresh; do not assume there
                are none.
              </p>
            )}
            {governanceAvailable && requests.length === 0 && (
              <p className="loginIntro">No live owner-change requests.</p>
            )}
            {requests.map((request) => {
              const targetLabel = labelFor(request.target_id)
              const executeAction = executeActionFor(request)
              const executable = canExecute(request, now, queue?.actorId)
              return (
                <div key={request.id} className="loginForm">
                  <p className="loginIntro">
                    <strong>{requestKindLabel(request)}</strong> — {targetLabel}
                    <br />
                    Status: {request.status}
                    <br />
                    Initiated by {labelFor(request.initiator_id)} at{" "}
                    {formatDateTime(request.created_at)}
                    {request.countersigner_id && (
                      <>
                        <br />
                        Countersigned by {labelFor(request.countersigner_id)}
                      </>
                    )}
                    <br />
                    Earliest execution (after 24-hour cooling-off):{" "}
                    {formatDateTime(request.not_before)}
                    <br />
                    Expires: {formatDateTime(request.expires_at)}
                  </p>
                  <p className="loginIntro">{requestPhaseLabel(request, now)}</p>
                  {canCountersign(request, now, queue?.actorId) && (
                    <button
                      type="button"
                      className="outlineButton"
                      disabled={governanceDisabled}
                      title={
                        stepUpMissing
                          ? "Enter your step-up password first"
                          : undefined
                      }
                      onClick={() =>
                        void governance("countersign-owner-change", {
                          requestId: request.id,
                          targetLabel,
                          confirmText:
                            `Countersign the demotion of ${targetLabel}? Only ` +
                            "the owner who did not initiate it can countersign. " +
                            "This does not demote them yet: the initiating " +
                            "owner must execute after the cooling-off period, " +
                            "and any owner may still reject it.",
                        })
                      }
                    >
                      Countersign demotion
                    </button>
                  )}
                  {executeAction && (
                    <button
                      type="button"
                      className="primaryButton loginButton"
                      disabled={governanceDisabled || !executable}
                      title={
                        stepUpMissing
                          ? "Enter your step-up password first"
                          : !executable
                            ? "Not executable yet — see the cooling-off/expiry note above"
                            : undefined
                      }
                      onClick={() =>
                        void governance(executeAction, {
                          userId: request.target_id,
                          requestId: request.id,
                          targetLabel,
                          confirmText:
                            executeAction === "execute-promotion"
                              ? `Execute promotion of ${targetLabel} to full ` +
                                "OWNER now? Either owner can " +
                                "execute. They will have the same authority " +
                                "as you, and their existing sessions will " +
                                "be revoked."
                              : `Execute demotion of ${targetLabel} from ` +
                                "OWNER to MANAGER now? Either owner can " +
                                "execute. Their existing sessions " +
                                "will be revoked.",
                        })
                      }
                    >
                      {executeAction === "execute-promotion"
                        ? "Execute promotion"
                        : "Execute demotion"}
                    </button>
                  )}
                  {canReject(request) && (
                    <button
                      type="button"
                      className="outlineButton"
                      disabled={governanceDisabled}
                      title={
                        stepUpMissing
                          ? "Enter your step-up password first"
                          : undefined
                      }
                      onClick={() =>
                        void governance("reject-owner-change", {
                          requestId: request.id,
                          targetLabel,
                          confirmText:
                            `Reject this ${requestKindLabel(request).toLowerCase()} ` +
                            `request for ${targetLabel}? It will not take effect. ` +
                            "Any owner may reject a live request.",
                        })
                      }
                    >
                      Reject request (veto/cancel)
                    </button>
                  )}
                </div>
              )
            })}

            {governanceAvailable && audit.length > 0 && (
              <details>
                <summary>Recent owner-change audit</summary>
                {queue?.governance?.nextCursor && (
                  <p className="loginIntro">
                    Showing the most recent {audit.length} audit entries; older
                    entries exist and are available via the audit cursor
                    (auditCursorAt/auditCursorId on the queue API).
                  </p>
                )}
                {audit.map((entry) => (
                  <p key={entry.id} className="loginIntro">
                    {formatDateTime(entry.created_at)} — {entry.action}:{" "}
                    {labelFor(entry.actor_id)} → {labelFor(entry.target_id)}
                    {entry.from_role && entry.to_role
                      ? ` (${entry.from_role} → ${entry.to_role})`
                      : ""}
                  </p>
                ))}
              </details>
            )}
          </>
        )}
      </section>
    </main>
  )
}
