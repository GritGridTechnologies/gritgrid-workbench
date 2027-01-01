import Link from "next/link"

/**
 * Legacy approval-link landing page. Bearer approval links are
 * retired: this page reads no token from the URL and posts nothing,
 * so a legacy link in browser history/logs carries no authority.
 * Decisions happen only in the authenticated pending-approvals
 * queue with step-up password, identically for both owners.
 */
export default function ApprovePage() {
  return (
    <main className="loginShell">
      <section className="loginPanel">
        <span className="workbenchEyebrow">OWNER DECISION</span>
        <h1>Approval links are retired</h1>
        <p className="loginIntro">
          Sign in as an owner and decide in the pending-approvals queue
          with your step-up password. Either owner may approve or reject.
        </p>
        <Link className="primaryButton loginButton" href="/pending">
          Open pending approvals
        </Link>
      </section>
    </main>
  )
}
