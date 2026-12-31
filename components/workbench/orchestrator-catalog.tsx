"use client"
import { useEffect, useState } from "react"
import { fetchOrchestratorCatalog, type OrchestratorCatalogResult } from "@/lib/orchestrator-catalog"

/** Consumes GET /api/ai/orchestrator/catalog. Registration metadata only:
 *  status/availability/health are always unknown (no probe is run).
 *  Permissions and limitations render verbatim from the allowlisted
 *  metadata so gated dispatch is visible, never implied read-only. */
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
          <article key={e.id}>
            <p>{e.displayName} ({e.id}) — {e.registrationState}, non-delegatable,
              status unknown, availability unknown, health unknown,
              entrypoint {e.entrypoint}
              {e.version ? `, version ${e.version}` : ""}
              {e.contractSchemaVersion ? `, contract ${e.contractSchemaVersion}` : ""}</p>
            {e.description ? <p>{e.description}</p> : null}
            {e.capabilities.length ? <p>Capabilities: {e.capabilities.join(", ")}</p> : null}
            {e.permissions.length ? <p>Permissions: {e.permissions.join(", ")}</p> : null}
            {e.requiredModelCapabilities.length
              ? <p>Required model capabilities: {e.requiredModelCapabilities.join(", ")}</p> : null}
            {e.limitations.length ? (
              <ul>{e.limitations.map((item) => <li key={item}>{item}</li>)}</ul>
            ) : null}
          </article>
        ))}
    </section>
  )
}
