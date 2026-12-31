/**
 * Orchestrator catalog consumption (gritgrid-ai PR #87 contract):
 * GET /api/ai/orchestrator/catalog via same-origin proxy.
 * Truthful-unknown: catalog presence proves registration metadata only.
 * No probe is run, so status/availability/health are ALWAYS "unknown"
 * here regardless of upstream claims; never render Techie healthy/ready.
 * Malformed/delegatable entries fail closed to unavailable/unknown.
 */
export const ORCHESTRATOR_CATALOG_PROXY_PATH = "/api/ai/orchestrator/catalog" as const

export type OrchestratorCatalogEntry = {
  id: string
  kind: "orchestrator"
  delegatable: false
  registrationState: "registered" | "unknown"
  entrypoint: string | null
  status: "unknown"
  availability: "unknown"
  health: "unknown"
}
export type OrchestratorCatalogResult =
  | { state: "loaded"; entries: OrchestratorCatalogEntry[] }
  | { state: "unavailable"; entries: []; detail: string }

const rec = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null

export function parseOrchestratorCatalog(payload: unknown): OrchestratorCatalogResult {
  const root = rec(payload)
  const list = Array.isArray(payload) ? payload : root?.orchestrators ?? root?.catalog ?? root?.entries
  if (!Array.isArray(list)) return { state: "unavailable", entries: [], detail: "Orchestrator catalog unavailable; status unknown." }
  const entries: OrchestratorCatalogEntry[] = []
  const seen = new Set<string>()
  for (const raw of list) {
    const e = rec(raw)
    // Fail closed on the WHOLE response: a mixed valid+malformed/delegatable
    // or duplicate-id catalog is never silently filtered into a partial truth.
    if (!e || typeof e.id !== "string" || !e.id || e.kind !== "orchestrator" || e.delegatable !== false || seen.has(e.id)) {
      return { state: "unavailable", entries: [], detail: "Orchestrator catalog unavailable; status unknown." }
    }
    seen.add(e.id)
    entries.push({
      id: e.id, kind: "orchestrator", delegatable: false,
      registrationState: e.registration_state === "registered" ? "registered" : "unknown",
      entrypoint: typeof e.entrypoint === "string" ? e.entrypoint : null,
      status: "unknown", availability: "unknown", health: "unknown",
    })
  }
  if (!entries.length) return { state: "unavailable", entries: [], detail: "Orchestrator catalog unavailable; status unknown." }
  return { state: "loaded", entries }
}

export type CatalogFetch = (input: string, init: { method: string; cache: string }) =>
  Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>

export async function fetchOrchestratorCatalog(fetchImpl: CatalogFetch): Promise<OrchestratorCatalogResult> {
  try {
    const r = await fetchImpl(ORCHESTRATOR_CATALOG_PROXY_PATH, { method: "GET", cache: "no-store" })
    if (!r.ok) return { state: "unavailable", entries: [], detail: "Orchestrator catalog unavailable; status unknown." }
    return parseOrchestratorCatalog(await r.json())
  } catch {
    return { state: "unavailable", entries: [], detail: "Orchestrator catalog unavailable; status unknown." }
  }
}
