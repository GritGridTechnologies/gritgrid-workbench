import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { isAllowedAiMethodPath, isBackendAbsentAiPath } from "../lib/ceo-centre.ts"
import { proxyAuthRoles, selectBackendTokenKind } from "../lib/workbench-helpers.ts"

const doc = readFileSync(new URL("../docs/dashboard-backend-contract.md", import.meta.url), "utf8")

type RoleLabel = "public" | "read" | "mutate" | "owner"
type Credential = "none" | "general" | "approver"

interface ContractRow {
  method: string
  docPath: string
  role: RoleLabel
  credential: Credential
}

// The complete forwarded-shape inventory this contract must document.
// [method, docPath, concretePath]
const EXPECTED: Array<[string, string, string]> = [
  ["GET", "health", "health"],
  ["GET", "agents", "agents"],
  ["GET", "agents/{name}", "agents/ceo"],
  ["POST", "agents/ceo/tasks", "agents/ceo/tasks"],
  ["GET", "workforce/status", "workforce/status"],
  ["GET", "tasks", "tasks"],
  ["POST", "tasks", "tasks"],
  ["GET", "tasks/{id}", "tasks/abc"],
  ["POST", "tasks/{id}/execute", "tasks/abc/execute"],
  ["POST", "tasks/{id}/cancel", "tasks/abc/cancel"],
  ["POST", "orchestrator/run", "orchestrator/run"],
  ["POST", "orchestrator/workflows/{id}/resume", "orchestrator/workflows/wf-1/resume"],
  ["GET", "artifacts", "artifacts"],
  ["GET", "artifacts/{id}", "artifacts/art-1"],
  ["GET", "providers", "providers"],
  ["GET", "memory", "memory"],
  ["POST", "memory", "memory"],
  ["PUT", "memory/{id}", "memory/3"],
  ["DELETE", "memory/{id}", "memory/3"],
  ["GET", "approvals", "approvals"],
  ["POST", "approvals/{id}/approve", "approvals/4/approve"],
  ["POST", "approvals/{id}/reject", "approvals/4/reject"],
  ["GET", "events", "events"],
  ["GET", "runs", "runs"],
]

const ROLE_LABEL_ROLES: Record<RoleLabel, readonly string[] | null> = {
  public: null,
  read: ["OWNER", "MANAGER", "EMPLOYEE"],
  mutate: ["OWNER", "MANAGER"],
  owner: ["OWNER"],
}

// A complete contract-table row: all four columns, nothing else on the
// line. Partial or malformed rows do not parse and therefore fail the
// completeness check below instead of being silently skipped.
const ROW_PATTERN =
  /^\| (GET|POST|PUT|DELETE) \| `([^`]+)` \| (public|read|mutate|owner) \| (none|general|approver) \|$/

function parseContractRows(markdown: string): ContractRow[] {
  const rows: ContractRow[] = []
  for (const line of markdown.split("\n")) {
    const match = ROW_PATTERN.exec(line.trim())
    if (!match) continue
    const [, method, docPath, role, credential] = match
    if (!method || !docPath || !role || !credential) continue
    rows.push({
      method,
      docPath,
      role: role as RoleLabel,
      credential: credential as Credential,
    })
  }
  return rows
}

/**
 * Every way the documented table can drift from the code, as messages.
 * An empty list means the document and the helpers agree exactly:
 * same row inventory (no missing, extra or duplicate rows), and for
 * each row the documented Role and Credential columns equal what
 * proxyAuthRoles / selectBackendTokenKind return for that shape.
 */
function contractDocErrors(markdown: string): string[] {
  const errors: string[] = []
  const rows = parseContractRows(markdown)
  const expectedByKey = new Map(EXPECTED.map(([method, docPath, concrete]) => [`${method} ${docPath}`, concrete]))
  const seen = new Set<string>()

  for (const row of rows) {
    const key = `${row.method} ${row.docPath}`
    if (seen.has(key)) errors.push(`duplicate row: ${key}`)
    seen.add(key)
    const concrete = expectedByKey.get(key)
    if (concrete === undefined) {
      errors.push(`unexpected row: ${key}`)
      continue
    }
    if (!isAllowedAiMethodPath(row.method, concrete)) {
      errors.push(`${key}: not in proxy allowlist`)
    }
    const documentedRoles = ROLE_LABEL_ROLES[row.role]
    const actualRoles = proxyAuthRoles(row.method, concrete)
    if (JSON.stringify(documentedRoles) !== JSON.stringify(actualRoles)) {
      errors.push(
        `${key}: documented role "${row.role}" (${JSON.stringify(documentedRoles)}) ` +
          `!= proxyAuthRoles ${JSON.stringify(actualRoles)}`,
      )
    }
    const actualCredential = selectBackendTokenKind(row.method, concrete)
    if (row.credential !== actualCredential) {
      errors.push(
        `${key}: documented credential "${row.credential}" != selectBackendTokenKind "${actualCredential}"`,
      )
    }
  }
  for (const key of expectedByKey.keys()) {
    if (!seen.has(key)) errors.push(`missing row: ${key}`)
  }
  return errors
}

test("contract doc table exactly matches proxy allowlist, roles and credentials", () => {
  assert.equal(parseContractRows(doc).length, EXPECTED.length, "documented row count")
  assert.deepEqual(contractDocErrors(doc), [])
})

test("incorrect documented role or credential fails the drift check", () => {
  // Role column drift: agents documented as mutate instead of read.
  const wrongRole = doc.replace("| GET | `agents` | read | general |", "| GET | `agents` | mutate | general |")
  assert.notEqual(wrongRole, doc)
  assert.ok(
    contractDocErrors(wrongRole).some((e) => e.includes("GET agents: documented role")),
    contractDocErrors(wrongRole).join("; "),
  )

  // Credential column drift: approval decision documented as general
  // instead of the approver credential.
  const wrongCredential = doc.replace(
    "| POST | `approvals/{id}/approve` | owner | approver |",
    "| POST | `approvals/{id}/approve` | owner | general |",
  )
  assert.notEqual(wrongCredential, doc)
  assert.ok(
    contractDocErrors(wrongCredential).some((e) => e.includes("documented credential")),
    contractDocErrors(wrongCredential).join("; "),
  )

  // Public health documented as carrying the general credential.
  const wrongHealth = doc.replace("| GET | `health` | public | none |", "| GET | `health` | public | general |")
  assert.notEqual(wrongHealth, doc)
  assert.ok(contractDocErrors(wrongHealth).length > 0)
})

test("missing, extra, duplicate or malformed rows fail the drift check", () => {
  const missing = doc.replace("| GET | `runs` | read | general |\n", "")
  assert.notEqual(missing, doc)
  assert.ok(contractDocErrors(missing).some((e) => e.includes("missing row: GET runs")))

  const extra = doc.replace(
    "| GET | `runs` | read | general |",
    "| GET | `runs` | read | general |\n| POST | `agents` | mutate | general |",
  )
  assert.ok(contractDocErrors(extra).some((e) => e.includes("unexpected row: POST agents")))

  const duplicate = doc.replace(
    "| GET | `runs` | read | general |",
    "| GET | `runs` | read | general |\n| GET | `runs` | read | general |",
  )
  assert.ok(contractDocErrors(duplicate).some((e) => e.includes("duplicate row: GET runs")))

  // A row with an unknown role label does not parse as a complete row,
  // so it surfaces as a missing row rather than passing unchecked.
  const malformed = doc.replace("| GET | `runs` | read | general |", "| GET | `runs` | everyone | general |")
  assert.notEqual(malformed, doc)
  assert.ok(contractDocErrors(malformed).some((e) => e.includes("missing row: GET runs")))
})

test("backend-absent shapes stay denied and documented as such", () => {
  for (const [method, path] of [
    ["POST", "orchestrator/techie/run"],
    ["GET", "orchestrator/catalog"],
    ["GET", "orchestrator/workflows/wf-1/events"],
    ["GET", "orchestrator/workflows/wf-1/events/snapshot"],
  ] as const) {
    assert.equal(isBackendAbsentAiPath(path), true, path)
    assert.equal(isAllowedAiMethodPath(method, path), false, `${method} ${path}`)
  }
  assert.ok(doc.includes("NOT VERIFIED"))
})
