import type { Metadata } from "next"
import Link from "next/link"
import { WORKBENCH_ROUTES } from "@/lib/workbench-ui-state"

export const metadata: Metadata = { title: "Page not found" }

/** Useful 404 for unknown routes (issue #8 Phase 1). */
export default function NotFound() {
  return (
    <main className="loginShell">
      <section className="loginPanel">
        <div className="loginBrand">
          <div className="workbenchLogo">G</div>
          <div>
            <strong>GritGrid</strong>
            <span>WORKBENCH</span>
          </div>
        </div>
        <span className="workbenchEyebrow">404 · PAGE NOT FOUND</span>
        <h1>This page does not exist</h1>
        <p className="loginIntro">
          The address may have changed, or the link may be incorrect. Open one of the
          Workbench views below instead.
        </p>
        <nav aria-label="Workbench views" className="notFoundLinks">
          {WORKBENCH_ROUTES.map((route) => (
            <Link key={route.path} href={route.path} className="outlineButton">
              {route.label}
            </Link>
          ))}
          <Link href="/login" className="primaryButton">
            Sign in
          </Link>
        </nav>
      </section>
    </main>
  )
}
