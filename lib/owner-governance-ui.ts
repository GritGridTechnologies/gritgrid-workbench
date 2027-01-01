/**
 * Pure UI helpers for Option C equal-owner governance on /pending.
 *
 * These mirror the server rules in lib/auth-flow.ts / lib/auth-server.ts
 * (24-hour cooling-off, 7-day request expiry, demotion countersign by the
 * owner who did not initiate, execution by the initiator only) so the page
 * can label requests and enable buttons truthfully. They are advisory
 * only: the server re-verifies actor, step-up password, eligibility,
 * cooling-off and expiry on every POST, and its refusal is final. The
 * GET /api/auth/pending returns the signed-in owner's own id as
 * actorId, so initiator-only / other-owner controls can be hidden
 * when it is present; when absent the helpers stay advisory and
 * the server refusal is final.
 */

export type GovernanceRequest = {
  id: string
  kind: string
  initiator_id: string
  target_id: string
  countersigner_id: string | null
  status: string
  not_before: string
  expires_at: string
  created_at: string
}

export type GovernanceAuditEntry = {
  id: string
  request_id: string | null
  actor_id: string | null
  target_id: string | null
  action: string
  from_role: string | null
  to_role: string | null
  from_status: string | null
  to_status: string | null
  created_at: string
}

export type GovernanceAction =
  | "promote-owner"
  | "execute-promotion"
  | "demote-owner"
  | "execute-demotion"
  | "countersign-owner-change"
  | "reject-owner-change"

export type GovernancePayload = {
  detail?: string
  requestId?: string
  kind?: string
  status?: string
  notBefore?: string | null
  expiresAt?: string | null
  promoted?: boolean
  demoted?: boolean
  emailRecipients?: number
  emailsSent?: number
  emailSent?: boolean
}

function timeMs(value: string | null | undefined): number {
  if (!value) return Number.NaN
  return new Date(value).getTime()
}

export function formatDateTime(value: string | null | undefined): string {
  const ms = timeMs(value)
  if (!Number.isFinite(ms)) return "an unknown time"
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(ms))
}

export function isExpired(request: GovernanceRequest, now: number): boolean {
  const expires = timeMs(request.expires_at)
  return Number.isFinite(expires) && now >= expires
}

export function isCoolingOff(request: GovernanceRequest, now: number): boolean {
  const notBefore = timeMs(request.not_before)
  return Number.isFinite(notBefore) && now < notBefore
}

export function isLiveRequest(request: GovernanceRequest): boolean {
  return request.status === "pending" || request.status === "countersigned"
}

/** Countersign exists only for demotions, while pending and unexpired.
 *  The server additionally requires the countersigner to be the owner who
 *  did not initiate; the UI cannot know that, so copy must say so. */
export function canCountersign(
  request: GovernanceRequest,
  now: number,
  actorId?: string | null,
): boolean {
  return (
    request.kind === "demote" &&
    request.status === "pending" &&
    !isExpired(request, now) &&
    // Only the owner who did not initiate may countersign.
    (!actorId || request.initiator_id !== actorId)
  )
}

/** Any owner may reject/cancel a live request, including an expired one
 *  (the server reject path has no expiry check), so this stays available
 *  to clear dead requests. */
export function canReject(request: GovernanceRequest): boolean {
  return isLiveRequest(request)
}

export function executeActionFor(
  request: GovernanceRequest,
): "execute-promotion" | "execute-demotion" | null {
  if (request.kind === "promote" && request.status === "pending")
    return "execute-promotion"
  if (request.kind === "demote" && request.status === "countersigned")
    return "execute-demotion"
  return null
}

/** Execution needs the right status (promotion: pending; demotion:
 *  countersigned), the cooling-off elapsed and the request unexpired.
 *  The server additionally requires the executor to be the initiator;
 *  hidden here when actorId is known. */
export function canExecute(
  request: GovernanceRequest,
  now: number,
  actorId?: string | null,
): boolean {
  return (
    executeActionFor(request) !== null &&
    !isCoolingOff(request, now) &&
    !isExpired(request, now) &&
    // Only the initiating owner may execute.
    (!actorId || request.initiator_id === actorId)
  )
}

export function requestKindLabel(request: GovernanceRequest): string {
  if (request.kind === "promote") return "Promotion to owner"
  if (request.kind === "demote") return "Demotion from owner to manager"
  return `Owner change (${request.kind})`
}

/** One truthful phase sentence: never claims a change has taken effect
 *  before execution, and names who still has to act. */
export function requestPhaseLabel(request: GovernanceRequest, now: number): string {
  if (!isLiveRequest(request))
    return `This request is ${request.status} and can no longer be acted on.`
  if (isExpired(request, now))
    return (
      `Expired at ${formatDateTime(request.expires_at)}. It can no longer be ` +
      "countersigned or executed and has not taken effect; reject it to clear it, " +
      "then initiate a new request if still wanted."
    )
  if (request.kind === "demote" && request.status === "pending")
    return (
      "Awaiting countersign by the owner who did not initiate this demotion. " +
      `Even after countersigning it cannot execute before ${formatDateTime(request.not_before)} ` +
      `(24-hour cooling-off) and expires ${formatDateTime(request.expires_at)}. ` +
      "Any owner may reject it before execution."
    )
  if (isCoolingOff(request, now))
    return (
      `Cooling off: this ${request.kind === "demote" ? "countersigned demotion" : "promotion"} ` +
      `has not taken effect and cannot execute before ${formatDateTime(request.not_before)}. ` +
      `It expires ${formatDateTime(request.expires_at)}; any owner may reject it before execution.`
    )
  return (
    `Cooling-off complete. The owner who initiated this request may execute it ` +
    `before it expires at ${formatDateTime(request.expires_at)}; it has not taken ` +
    "effect yet, and any owner may still reject it before execution."
  )
}

/** Truthful mail sentence from the server's reported counts. Never claim
 *  anyone was emailed when the server did not report a sent email. */
export function emailNotice(payload: GovernancePayload | null): string {
  if (!payload) return ""
  if (
    typeof payload.emailsSent === "number" &&
    typeof payload.emailRecipients === "number"
  ) {
    if (payload.emailsSent > 0)
      return ` Notification emails sent: ${payload.emailsSent} of ${payload.emailRecipients}.`
    return " No notification email could be sent — tell the people involved directly."
  }
  if (typeof payload.emailSent === "boolean")
    return payload.emailSent
      ? " A notification email was sent."
      : " The notification email could not be sent — tell them directly."
  return ""
}

/** Success notice per action. Initiation/countersign/rejection notices
 *  explicitly say the role has not changed yet. */
export function governanceNotice(
  action: GovernanceAction,
  payload: GovernancePayload | null,
  targetLabel: string,
): string {
  const mail = emailNotice(payload)
  switch (action) {
    case "promote-owner":
      return (
        `Promotion initiated for ${targetLabel}. They do not have owner access yet: ` +
        `after the 24-hour cooling-off (earliest ${formatDateTime(payload?.notBefore)}) ` +
        `the initiating owner must execute it before ${formatDateTime(payload?.expiresAt)}, ` +
        `and any owner may reject it in the meantime.${mail}`
      )
    case "demote-owner":
      return (
        `Demotion initiated for ${targetLabel}. They are still an owner: the other ` +
        `owner must countersign, the 24-hour cooling-off must elapse (earliest ` +
        `${formatDateTime(payload?.notBefore)}), and the initiating owner must then ` +
        `execute it before ${formatDateTime(payload?.expiresAt)}. Any owner may ` +
        `reject it before execution.${mail}`
      )
    case "countersign-owner-change":
      return (
        `Demotion countersigned for ${targetLabel}. It has not taken effect yet: ` +
        `it can only be executed by the initiating owner after the cooling-off ` +
        `period, and any owner may still reject it before execution.${mail}`
      )
    case "reject-owner-change":
      return `Owner-change request for ${targetLabel} rejected. It will not take effect.${mail}`
    case "execute-promotion":
      return (
        `${targetLabel} now has owner access, equal to the other owner. Their ` +
        `existing sessions were revoked; they must sign in again.${mail}`
      )
    case "execute-demotion":
      return (
        `${targetLabel} has been demoted from owner to manager. Their existing ` +
        `sessions were revoked; they must sign in again.${mail}`
      )
  }
}
