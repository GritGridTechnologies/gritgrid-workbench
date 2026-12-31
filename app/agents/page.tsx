import type { Metadata } from "next"
import { WorkforceDashboard } from "@/components/workbench/workforce-dashboard"
import { OrchestratorCatalog } from "@/components/workbench/orchestrator-catalog"

export const metadata: Metadata = { title: "Agents" }

/** Stable deep link for the Agents view (issue #8 Phase 1). */
export default function AgentsPage() {
  return (<><WorkforceDashboard view="Agents" /><OrchestratorCatalog /></>)
}
