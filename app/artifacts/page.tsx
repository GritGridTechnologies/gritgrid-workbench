import type { Metadata } from "next"
import { WorkforceDashboard } from "@/components/workbench/workforce-dashboard"

export const metadata: Metadata = { title: "Artifacts" }

/** Stable deep link for the Artifacts view (issue #8 Phase 1). */
export default function ArtifactsPage() {
  return <WorkforceDashboard view="Artifacts" />
}
