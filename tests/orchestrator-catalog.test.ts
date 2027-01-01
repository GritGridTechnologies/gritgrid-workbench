import { test } from "node:test"
import assert from "node:assert/strict"
import { parseOrchestratorCatalog, fetchOrchestratorCatalog } from "../lib/orchestrator-catalog.ts"
import { isAllowedAiPath } from "../lib/ceo-centre.ts"

const good = { orchestrators: [{ id: "techie", kind: "orchestrator", delegatable: false,
  registration_state: "registered", entrypoint: "POST /orchestrator/techie/run",
  status: "healthy", availability: "available", health: "healthy" }] }

test("allowlist exact catalog only", () => {
  assert.equal(isAllowedAiPath("orchestrator/catalog"), false) // backend-absent, denied pre-upstream
  assert.equal(isAllowedAiPath("orchestrator/catalog/extra"), false)
  assert.equal(isAllowedAiPath("orchestrator/catalogx"), false)
})
test("upstream healthy claims never upgrade unknown", () => {
  const r = parseOrchestratorCatalog(good)
  assert.equal(r.state, "loaded")
  if (r.state === "loaded") {
    assert.equal(r.entries[0].health, "unknown")
    assert.equal(r.entries[0].availability, "unknown")
    assert.equal(r.entries[0].status, "unknown")
    assert.equal(r.entries[0].delegatable, false)
  }
})
test("delegatable/malformed fail closed unavailable", () => {
  assert.equal(parseOrchestratorCatalog({ orchestrators: [{ id: "techie", kind: "orchestrator", delegatable: true }] }).state, "unavailable")
  assert.equal(parseOrchestratorCatalog(null).state, "unavailable")
  assert.equal(parseOrchestratorCatalog({}).state, "unavailable")
})
test("fetch errors unavailable unknown, no throw", async () => {
  const r = await fetchOrchestratorCatalog(async () => { throw new Error("down") })
  assert.equal(r.state, "unavailable")
  const r2 = await fetchOrchestratorCatalog(async () => ({ ok: false, status: 404, json: async () => ({}) }))
  assert.equal(r2.state, "unavailable")
})

test("mixed valid+malformed/delegatable/duplicate fails closed whole response", () => {
  const valid = good.orchestrators[0]
  for (const bad of [
    { orchestrators: [valid, { id: "x", kind: "orchestrator", delegatable: true }] },
    { orchestrators: [valid, null] },
    { orchestrators: [valid, { ...valid }] },
    { orchestrators: [{ id: "x", kind: "agent", delegatable: false }, valid] },
  ]) assert.equal(parseOrchestratorCatalog(bad).state, "unavailable")
})
test("component consumption is wired into Agents page, unknown-only", async () => {
  const { readFileSync } = await import("node:fs")
  const page = readFileSync(new URL("../app/agents/page.tsx", import.meta.url), "utf8")
  const comp = readFileSync(new URL("../components/workbench/orchestrator-catalog.tsx", import.meta.url), "utf8")
  assert.match(page, /OrchestratorCatalog/)
  assert.match(comp, /fetchOrchestratorCatalog/)
  assert.match(comp, /status unknown/i)
  assert.doesNotMatch(comp, /healthy|ready/i)
})

const full = { orchestrators: [{ id: "techie", name: "techie", display_name: "Techie",
  kind: "orchestrator", delegatable: false, registration_state: "registered",
  description: "Central orchestration.", capabilities: ["intake", "policy_gate"],
  required_model_capabilities: [], permissions: ["orchestration", "task_creation", "gated_executor_dispatch"],
  limitations: ["Non-delegatable orchestrator."],
  entrypoint: "POST /orchestrator/techie/run", version: "1", contract_schema_version: "1",
  status: "unknown", availability: "unknown", health: "unknown" }], health: "unknown" }

test("full allowlisted metadata is consumed, gated permissions visible", () => {
  const r = parseOrchestratorCatalog(full)
  assert.equal(r.state, "loaded")
  if (r.state === "loaded") {
    const e = r.entries[0]
    assert.equal(e.displayName, "Techie")
    assert.deepEqual(e.capabilities, ["intake", "policy_gate"])
    assert.deepEqual(e.permissions, ["orchestration", "task_creation", "gated_executor_dispatch"])
    assert.equal(e.permissions.includes("read_only"), false)
    assert.deepEqual(e.limitations, ["Non-delegatable orchestrator."])
    assert.equal(e.version, "1")
    assert.equal(e.health, "unknown")
  }
})
test("non-allowlisted field fails closed whole response, never rendered", () => {
  const leaked = { orchestrators: [{ ...full.orchestrators[0], internal_endpoint: "http://10.0.0.1/admin" }] }
  assert.equal(parseOrchestratorCatalog(leaked).state, "unavailable")
  assert.equal(parseOrchestratorCatalog({ ...full, operator_note: "x" }).state, "unavailable")
})
test("canonical root shape only, root health claim rejected", () => {
  assert.equal(parseOrchestratorCatalog(full.orchestrators).state, "unavailable")
  assert.equal(parseOrchestratorCatalog({ catalog: full.orchestrators }).state, "unavailable")
  assert.equal(parseOrchestratorCatalog({ entries: full.orchestrators }).state, "unavailable")
  assert.equal(parseOrchestratorCatalog({ ...full, health: "healthy" }).state, "unavailable")
})
test("type-confused or unbounded metadata fails closed", () => {
  const base = full.orchestrators[0]
  for (const bad of [
    { ...base, capabilities: "intake" },
    { ...base, capabilities: ["intake", "intake"] },
    { ...base, capabilities: [{ nested: true }] },
    { ...base, permissions: Array(33).fill("x") },
    { ...base, limitations: [42] },
    { ...base, description: "x".repeat(501) },
    { ...base, version: 1 },
    { ...base, name: "other" },
    { ...base, registration_state: "live" },
    { ...base, id: "Techie/../admin" },
  ]) assert.equal(parseOrchestratorCatalog({ orchestrators: [bad] }).state, "unavailable")
})
test("entrypoint must be a same-origin route, never a host or traversal", () => {
  const base = full.orchestrators[0]
  for (const entrypoint of [
    "POST http://10.0.0.1/admin", "POST /orchestrator/../admin",
    "POST //evil.example/run", "DELETE /orchestrator/techie/run",
    "POST /orchestrator/techie/run?token=x", "",
  ]) assert.equal(parseOrchestratorCatalog({ orchestrators: [{ ...base, entrypoint }] }).state, "unavailable")
})


test("bounded read: redirect error + signal, oversize/304 unavailable", async () => {
  const seen: Array<Record<string, unknown>> = []
  const streamOf = (text: string) => new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(text)); controller.close() },
  })
  const fetchStream = (status: number, text: string) => async (_input: string, init: Record<string, unknown>) => {
    seen.push(init)
    return { ok: status < 300, status, json: async () => { throw new Error("json must not be used") }, body: streamOf(text) }
  }
  const loaded = await fetchOrchestratorCatalog(fetchStream(200, JSON.stringify(good)) as never)
  assert.equal(loaded.state, "loaded")
  assert.equal(seen[0].redirect, "error")
  assert.ok(seen[0].signal instanceof AbortSignal)
  const oversize = await fetchOrchestratorCatalog(fetchStream(200, "x".repeat(300 * 1024)) as never)
  assert.equal(oversize.state, "unavailable")
  for (const status of [304, 204, 205]) {
    const r = await fetchOrchestratorCatalog(fetchStream(status, "") as never)
    assert.equal(r.state, "unavailable", String(status))
  }
})
