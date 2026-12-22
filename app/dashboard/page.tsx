import type { Metadata } from "next"
import { WorkforceDashboard } from "@/components/workbench/workforce-dashboard"

export const metadata: Metadata = { title: "Dashboard" }

/** Stable deep link for the Dashboard view (issue #8 Phase 1). */
export default function DashboardPage() {
  return <WorkforceDashboard view="Dashboard" />
}
