import type { Metadata } from "next"
import { WorkforceDashboard } from "@/components/workbench/workforce-dashboard"

export const metadata: Metadata = { title: "Providers" }

/** Stable deep link for the Providers view (issue #8 Phase 1). */
export default function ProvidersPage() {
  return <WorkforceDashboard view="Providers" />
}
