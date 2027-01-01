/**
 * Orchestrator catalog consumption (gritgrid-ai #122/#129 contract):
 * GET /api/ai/orchestrator/catalog via same-origin proxy.
 * Truthful-unknown: catalog presence proves registration metadata only.
 * No probe is run, so status/availability/health are ALWAYS "unknown"
 * here regardless of upstream claims; never render Techie as live.
 * The parser mirrors the backend disclosure allowlist exactly: any
 * field outside it (internal endpoint, operator note, ...) fails the
 * WHOLE response closed instead of being silently dropped or rendered.
 * Malformed/delegatable/duplicate entries likewise fail closed.
 */
export const ORCHESTRATOR_CATALOG_PROXY_PATH = "/api/ai/orchestrator/catalog" as const

export type OrchestratorCatalogEntry = {
  id: string
  name: string
  displayName: string
  kind: "orchestrator"
  delegatable: false
  registrationState: "registered" | "unknown"
  description: string | null
  capabilities: string[]
  requiredModelCapabilities: string[]
  permissions: string[]
  limitations: string[]
  entrypoint: string
  version: string | null
  contractSchemaVersion: string | null
  status: "unknown"
  availability: "unknown"
  health: "unknown"
}
export type OrchestratorCatalogResult =
  | { state: "loaded"; entries: OrchestratorCatalogEntry[] }
  | { state: "unavailable"; entries: []; detail: string }

const UNAVAILABLE: OrchestratorCatalogResult = {
  state: "unavailable", entries: [],
  detail: "Orchestrator catalog unavailable; status unknown.",
}

// Exact backend disclosure allowlist (gritgrid-ai #129). Anything else
// in an entry is a contract breach, not metadata to pass through.
const ENTRY_FIELDS = new Set([
  "id", "name", "display_name", "status", "availability",
  "registration_state", "kind", "description", "capabilities",
  "required_model_capabilities", "permissions", "limitations",
  "entrypoint", "version", "contract_schema_version", "health",
  "delegatable",
])
const ROOT_FIELDS = new Set(["orchestrators", "health"])
const SLUG = /^[a-z][a-z0-9_-]{0,63}$/
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/
// Same-origin route only: "POST /orchestrator/techie/run". A host, query,
// fragment, traversal or doubled separator can never be an entrypoint.
const ENTRYPOINT = /^(GET|POST) \/[a-z0-9][a-z0-9/_-]{0,118}$/
const MAX_ENTRIES = 16

const rec = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null

const boundedText = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v) ? v : null

function slugList(v: unknown): string[] | null {
  if (v === undefined) return []
  if (!Array.isArray(v) || v.length > 32) return null
  const out: string[] = []
  for (const item of v) {
    if (typeof item !== "string" || !SLUG.test(item) || out.includes(item)) return null
    out.push(item)
  }
  return out
}

function textList(v: unknown): string[] | null {
  if (v === undefined) return []
  if (!Array.isArray(v) || v.length > 16) return null
  const out: string[] = []
  for (const item of v) {
    const text = boundedText(item, 500)
    if (text === null || out.includes(text)) return null
    out.push(text)
  }
  return out
}

export function parseOrchestratorCatalog(payload: unknown): OrchestratorCatalogResult {
  const root = rec(payload)
  // Canonical shape only: { orchestrators: [...], health: "unknown" }.
  // Legacy aliases (bare array, catalog/entries keys) are not the contract.
  if (!root || Object.keys(root).some((k) => !ROOT_FIELDS.has(k))) return UNAVAILABLE
  if (root.health !== undefined && root.health !== "unknown") return UNAVAILABLE
  const list = root.orchestrators
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_ENTRIES) return UNAVAILABLE
  const entries: OrchestratorCatalogEntry[] = []
  const seen = new Set<string>()
  for (const raw of list) {
    const e = rec(raw)
    // Fail closed on the WHOLE response: a mixed valid+malformed/delegatable
    // or duplicate-id catalog is never silently filtered into a partial truth.
    if (!e || Object.keys(e).some((k) => !ENTRY_FIELDS.has(k))) return UNAVAILABLE
    if (typeof e.id !== "string" || !SLUG.test(e.id) || seen.has(e.id)) return UNAVAILABLE
    if (e.kind !== "orchestrator" || e.delegatable !== false) return UNAVAILABLE
    if (e.registration_state !== "registered" && e.registration_state !== "unknown") return UNAVAILABLE
    if (e.name !== undefined && e.name !== e.id) return UNAVAILABLE
    const displayName = e.display_name === undefined ? e.id : boundedText(e.display_name, 80)
    const description = e.description === undefined ? null : boundedText(e.description, 500)
    const version = e.version === undefined ? null
      : typeof e.version === "string" && VERSION.test(e.version) ? e.version : undefined
    const contractSchemaVersion = e.contract_schema_version === undefined ? null
      : typeof e.contract_schema_version === "string" && VERSION.test(e.contract_schema_version)
        ? e.contract_schema_version : undefined
    const capabilities = slugList(e.capabilities)
    const requiredModelCapabilities = slugList(e.required_model_capabilities)
    const permissions = slugList(e.permissions)
    const limitations = textList(e.limitations)
    if (displayName === null || description === null && e.description !== undefined) return UNAVAILABLE
    if (version === undefined || contractSchemaVersion === undefined) return UNAVAILABLE
    if (!capabilities || !requiredModelCapabilities || !permissions || !limitations) return UNAVAILABLE
    if (typeof e.entrypoint !== "string" || !ENTRYPOINT.test(e.entrypoint)
      || e.entrypoint.includes("//") || e.entrypoint.includes("..")) return UNAVAILABLE
    seen.add(e.id)
    entries.push({
      id: e.id, name: e.id, displayName,
      kind: "orchestrator", delegatable: false,
      registrationState: e.registration_state,
      description, capabilities, requiredModelCapabilities,
      permissions, limitations,
      entrypoint: e.entrypoint, version, contractSchemaVersion,
      // Upstream status/availability/health claims are never surfaced:
      // no probe ran, so all three stay unknown whatever was claimed.
      status: "unknown", availability: "unknown", health: "unknown",
    })
  }
  return { state: "loaded", entries }
}

export type CatalogFetch = (
  input: string,
  init: { method: string; cache: string; redirect: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown>; body?: ReadableStream<Uint8Array> | null }>

/** Bounded body read (#54 residual): stream at most MAX bytes; an
 * oversize or unparseable body fails closed, never a partial parse.
 * Injected fakes without a body stream fall back to json(). */
export const MAX_RESPONSE_BYTES = 262144
async function readBoundedJson(res: {
  json: () => Promise<unknown>
  body?: ReadableStream<Uint8Array> | null
}): Promise<unknown> {
  if (!res.body || typeof res.body.getReader !== "function") {
    return res.json().catch(() => null)
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(value)
    }
  } catch {
    return null
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength }
  try {
    return JSON.parse(new TextDecoder().decode(merged)) as unknown
  } catch {
    return null
  }
}

export async function fetchOrchestratorCatalog(fetchImpl: CatalogFetch): Promise<OrchestratorCatalogResult> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 15_000)
  try {
    const r = await fetchImpl(ORCHESTRATOR_CATALOG_PROXY_PATH, {
      method: "GET", cache: "no-store", redirect: "error", signal: controller.signal,
    })
    if (!r.ok || r.status === 304 || r.status === 204 || r.status === 205) return UNAVAILABLE
    return parseOrchestratorCatalog(await readBoundedJson(r))
  } catch {
    return UNAVAILABLE
  } finally {
    clearTimeout(timeout)
  }
}
