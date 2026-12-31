"use client"
import { useEffect, useState } from "react"
import { fetchOrchestratorCatalog, type OrchestratorCatalogResult } from "@/lib/orchestrator-catalog"

/** Consumes GET /api/ai/orchestrator/catalog. Registration metadata only:
 *  status/availability/health are always unknown (no probe is run). */
export function OrchestratorCatalog() {
  const [result, setResult] = useState<OrchestratorCatalogResult | null>(null)
  useEffect(() => {
    let live = true
    fetchOrchestratorCatalog((input, init) => fetch(input, init as RequestInit))
      .then((r) => { if (live) setResult(r) })
    return () => { live = false }
  }, [])
  return (
    <section aria-label="Orchestrator catalog">
      <h2>Orchestrator</h2>
      {result === null ? <p>Loading orchestrator catalog; status unknown.</p>
        : result.state === "unavailable" ? <p>{result.detail}</p>
        : result.entries.map((e) => (
          <p key={e.id}>{e.id} — {e.registrationState}, non-delegatable, status unknown, health unknown{e.entrypoint ? `, entrypoint ${e.entrypoint}` : ""}</p>
        ))}
    </section>
  )
}
