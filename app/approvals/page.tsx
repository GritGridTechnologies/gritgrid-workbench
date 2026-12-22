import type { Metadata } from "next"
import { WorkforceDashboard } from "@/components/workbench/workforce-dashboard"

export const metadata: Metadata = { title: "Approvals" }

/** Stable deep link for the Approvals view (issue #8 Phase 1). */
export default function ApprovalsPage() {
  return <WorkforceDashboard view="Approvals" />
}
