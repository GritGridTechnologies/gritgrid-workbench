import type { Metadata } from "next"
import { WorkforceDashboard } from "@/components/workbench/workforce-dashboard"

export const metadata: Metadata = { title: "Tasks" }

/** Stable deep link for the Tasks view (issue #8 Phase 1). */
export default function TasksPage() {
  return <WorkforceDashboard view="Tasks" />
}
