import type { Metadata } from "next"
import { WorkforceDashboard } from "@/components/workbench/workforce-dashboard"

export const metadata: Metadata = { title: "CEO Control Centre" }

/** Stable deep link for the CEO Control Centre view (issue #8 Phase 1). */
export default function CEOPage() {
  return <WorkforceDashboard view="CEO" />
}
