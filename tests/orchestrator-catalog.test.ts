import { test } from "node:test"
import assert from "node:assert/strict"
import { parseOrchestratorCatalog, fetchOrchestratorCatalog } from "../lib/orchestrator-catalog.ts"
import { isAllowedAiPath } from "../lib/ceo-centre.ts"

const good = { orchestrators: [{ id: "techie", kind: "orchestrator", delegatable: false,
  registration_state: "registered", entrypoint: "POST /orchestrator/techie/run",
  status: "healthy", availability: "available", health: "healthy" }] }

test("allowlist exact catalog only", () => {
  assert.equal(isAllowedAiPath("orchestrator/catalog"), true)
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
