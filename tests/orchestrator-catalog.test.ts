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
