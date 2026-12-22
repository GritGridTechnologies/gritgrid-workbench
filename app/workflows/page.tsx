import type { Metadata } from "next"
import { WorkforceDashboard } from "@/components/workbench/workforce-dashboard"

export const metadata: Metadata = { title: "Workflows" }

/** Stable deep link for the Workflows view (issue #8 Phase 1). */
export default function WorkflowsPage() {
  return <WorkforceDashboard view="Workflows" />
}
