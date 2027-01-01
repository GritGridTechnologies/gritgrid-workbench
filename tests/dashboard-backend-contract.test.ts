import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { isAllowedAiMethodPath, isBackendAbsentAiPath } from "../lib/ceo-centre.ts"
import {
  backendHealthIsOk,
  proxyAuthRoles,
  selectBackendTokenKind,
} from "../lib/workbench-helpers.ts"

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
  ["POST", "api/agents/ceo/tasks", "agents/ceo/tasks"],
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
// line. Partial or malformed rows do not parse as rows; they are
// reported by malformedContractTableLines below instead of being
// silently skipped (GPT P3 on gritgrid-workbench #45: an additional
// malformed row beside all valid rows must fail, not be ignored).
const ROW_PATTERN =
  /^\| (GET|POST|PUT|DELETE) \| `([^`]+)` \| (public|read|mutate|owner) \| (none|general|approver) \|$/
const TABLE_HEADER = "| Method | Backend path | Role | Credential |"
// Exactly four separator columns, matching the four-column header:
// a three- or five-column separator is drift, not a valid table
// (Astra P3 on gritgrid-workbench #46).
const SEPARATOR_PATTERN = /^\|(?:\s*:?-{3,}:?\s*\|){4}$/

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
 * Every table line in the document that is neither the header, the
 * four-column separator immediately after it, nor a complete valid
 * row. Unknown role/credential labels, missing/extra columns, a
 * repeated header, or any other pipe line in the section is drift,
 * even when all expected rows are also present and valid.
 */
function malformedContractTableLines(markdown: string): string[] {
  const lines = markdown.split("\n")
  const headerIndexes = lines
    .map((line, index) => (line.trim() === TABLE_HEADER ? index : -1))
    .filter((index) => index !== -1)
  if (headerIndexes.length === 0) return [`missing contract table header: ${TABLE_HEADER}`]
  const malformed: string[] = []
  if (headerIndexes.length > 1) {
    malformed.push(`duplicate contract table header: ${TABLE_HEADER}`)
  }
  const headerIndex = headerIndexes[0]!
  // Scan the whole document, not just the contract section: this
  // contract has exactly one table, so a malformed row or a second
  // table after a later heading is drift too, not an escape hatch
  // (Astra P3 on gritgrid-workbench #46). The separator is valid
  // only immediately after the header, with exactly four columns.
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim()
    if (!line.startsWith("|")) continue
    if (i === headerIndex) continue
    if (i === headerIndex + 1 && SEPARATOR_PATTERN.test(line)) continue
    if (ROW_PATTERN.test(line)) continue
    malformed.push(`malformed contract table row: ${line}`)
  }
  return malformed
}


// Prose claims that are part of the contract, not decoration (Astra
// F2-F5, gritgrid-ai Issue #70 comment 8279068964): deleting the
// backend-absent section, the CEO rewrite exception, the scoped
// approver/fail-closed caveat, or the HTTP-200-degraded health caveat
// must fail this check, not stay green. Compared with whitespace
// collapsed so line wrapping alone is not drift.
const REQUIRED_DOC_PHRASES = [
  "Explicitly not forwarded (backend-absent)",
  "`POST orchestrator/techie/run`",
  "`GET orchestrator/catalog`",
  "`GET orchestrator/workflows/{id}/events`",
  "`GET orchestrator/workflows/{id}/events/snapshot`",
  "sole rewrite exception: proxy path `agents/ceo/tasks` is rewritten " +
    "to backend path `/api/agents/ceo/tasks`",
  "`approvals/{id}` and `memory/{id}` ids are numeric only",
  "intended backend principal `workbench-approver`",
  "Scope of the fail-closed claim (Workbench code only)",
  "rather than accepting any named principal",
  "is backend-side and NOT proven",
  "can return HTTP 200 with a degraded body, so a 200 is not proof of health",
  "`api` may be absent, but if present it must also report `healthy`",
] as const

function missingRequiredPhrases(markdown: string): string[] {
  const normalized = markdown.replace(/\s+/g, " ")
  return REQUIRED_DOC_PHRASES.filter((phrase) => !normalized.includes(phrase)).map(
    (phrase) => `missing required contract statement: ${phrase}`,
  )
}

// The allowlist itself is pinned by source, not only by the hand-kept
// EXPECTED inventory above: adding a forwarded shape to
// ALLOWED_METHOD_PATHS (or a backend-absent shape) without updating
// EXPECTED, the document and this pin in the same slice fails here
// (Astra F2: an undocumented new shape must not stay green).
const PINNED_ALLOWED_METHOD_PATHS = [
  '[["GET"], /^health$/]',
  '[["GET"], /^agents(?:\\/[^/]+)?$/]',
  '[["POST"], /^agents\\/ceo\\/tasks$/]',
  '[["GET"], /^workforce\\/status$/]',
  '[["GET", "POST"], /^tasks$/]',
  '[["GET"], /^tasks\\/[^/]+$/]',
  '[["POST"], /^tasks\\/[^/]+\\/(?:execute|cancel)$/]',
  '[["POST"], /^orchestrator\\/run$/]',
  '[["POST"], /^orchestrator\\/workflows\\/[^/]+\\/resume$/]',
  '[["GET"], /^artifacts(?:\\/[^/]+)?$/]',
  '[["GET"], /^providers$/]',
  '[["GET", "POST"], /^memory$/]',
  '[["PUT", "DELETE"], /^memory\\/\\d+$/]',
  '[["GET"], /^approvals$/]',
  '[["POST"], /^approvals\\/\\d+\\/(?:approve|reject)$/]',
  '[["GET"], /^events$/]',
  '[["GET"], /^runs$/]',
]
const PINNED_BACKEND_ABSENT_PATHS = [
  "/^orchestrator\\/techie\\/run$/",
  "/^orchestrator\\/catalog$/",
  "/^orchestrator\\/workflows\\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\\/events(?:\\/snapshot)?$/",
]

function pinnedListEntries(source: string, name: string): string[] {
  const start = source.indexOf(`const ${name}`)
  if (start === -1) return [`missing ${name}`]
  const end = source.indexOf("\n]", start)
  if (end === -1) return [`unterminated ${name}`]
  return source
    .slice(start, end)
    .split("\n")
    .map((line) => line.trim().replace(/,$/, ""))
    .filter((line) => line.startsWith("[[") || line.startsWith("/^"))
}

/**
 * Every way the documented table can drift from the code, as messages.
 * An empty list means the document and the helpers agree exactly:
 * same row inventory (no missing, extra or duplicate rows), and for
 * each row the documented Role and Credential columns equal what
 * proxyAuthRoles / selectBackendTokenKind return for that shape.
 */
function contractDocErrors(markdown: string): string[] {
  const errors: string[] = [
    ...malformedContractTableLines(markdown),
    ...missingRequiredPhrases(markdown),
  ]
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
  assert.ok(contractDocErrors(malformed).some((e) => e.includes("malformed contract table row")))
})

test("an additional malformed table row beside all valid rows fails the drift check", () => {
  // GPT P3 on gritgrid-workbench #45: every expected row stays present
  // and valid, so only malformed-row validation can catch these.
  const insertions = [
    "| GET | `runs` | everyone | general |", // unknown role label
    "| GET | `runs` | read | admin |", // unknown credential label
    "| FETCH | `runs` | read | general |", // unknown method
    "| GET | `runs` | read |", // missing column
    "| GET | `runs` | read | general | extra |", // extra column
    "| GET | runs | read | general |", // unquoted path
    "| not a contract row |",
  ]
  for (const inserted of insertions) {
    const withExtra = doc.replace(
      "| GET | `runs` | read | general |",
      `| GET | \`runs\` | read | general |\n${inserted}`,
    )
    assert.notEqual(withExtra, doc, inserted)
    // All valid rows still parse — the failure must come from the
    // malformed-row check, not a missing/extra parsed row.
    assert.equal(parseContractRows(withExtra).length, EXPECTED.length, inserted)
    assert.ok(
      contractDocErrors(withExtra).some((e) => e.includes("malformed contract table row")),
      `${inserted}: ${contractDocErrors(withExtra).join("; ")}`,
    )
  }
  // A malformed row separated from the table by a blank line, still
  // inside the contract section, is likewise not silently ignored.
  const detached = doc.replace(
    "| GET | `runs` | read | general |\n",
    "| GET | `runs` | read | general |\n\n| GET | `runs` | everyone | general |\n",
  )
  assert.notEqual(detached, doc)
  assert.ok(contractDocErrors(detached).some((e) => e.includes("malformed contract table row")))
  // Control: the unmodified document has no malformed table lines.
  assert.deepEqual(malformedContractTableLines(doc), [])
})

test("separator width and post-heading/second-table rows fail the drift check", () => {
  // Separator must have exactly four columns (Astra P3 on #46).
  for (const separator of ["|---|---|---|", "|---|---|---|---|---|", "|---|---|---|---| extra |"]) {
    const mutated = doc.replace("|---|---|---|---|", separator)
    assert.notEqual(mutated, doc, separator)
    assert.ok(
      contractDocErrors(mutated).some((e) => e.includes("malformed contract table row")),
      `${separator}: ${contractDocErrors(mutated).join("; ")}`,
    )
  }
  // A malformed row after a later heading, or a whole second table,
  // cannot escape by leaving the contract section.
  const afterHeading = `${doc}\n## Appendix\n\n| GET | \`runs\` | everyone | general |\n`
  assert.ok(contractDocErrors(afterHeading).some((e) => e.includes("malformed contract table row")))
  const secondTable = `${doc}\n## Appendix\n\n${TABLE_HEADER}\n|---|---|---|---|\n| GET | \`runs\` | read | general |\n`
  assert.ok(contractDocErrors(secondTable).some((e) => e.includes("duplicate contract table header")))
  // Control: unmodified document still clean.
  assert.deepEqual(malformedContractTableLines(doc), [])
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


test("completeness mutations: deleted sections and caveats fail (Astra F2/F4/F5)", () => {
  // Deleting the whole backend-absent section stays green no longer.
  const absentStart = doc.indexOf("## Explicitly not forwarded")
  const absentEnd = doc.indexOf("## Authenticated smoke checklist")
  assert.ok(absentStart !== -1 && absentEnd > absentStart)
  const withoutAbsent = doc.slice(0, absentStart) + doc.slice(absentEnd)
  assert.ok(
    contractDocErrors(withoutAbsent).some((e) => e.includes("backend-absent")),
    contractDocErrors(withoutAbsent).join("; "),
  )
  // Each load-bearing caveat, removed on its own, fails.
  for (const fragment of [
    "sole rewrite exception",
    "intended\n  backend principal `workbench-approver`",
    "Scope of the fail-closed claim (Workbench code only)",
    "can return HTTP 200 with a\ndegraded body",
    "`api` may be absent",
    "`approvals/{id}` and `memory/{id}` ids are numeric only",
  ]) {
    const mutated = doc.replace(fragment, "REMOVED")
    assert.notEqual(mutated, doc, fragment)
    assert.ok(
      contractDocErrors(mutated).some((e) => e.includes("missing required contract statement")),
      `${fragment}: ${contractDocErrors(mutated).join("; ")}`,
    )
  }
  // The pre-F3 backend path (proxy path documented as backend path)
  // is drift: missing the real row, unexpected old row.
  const oldCeoPath = doc.replace(
    "| POST | `api/agents/ceo/tasks` | mutate | general |",
    "| POST | `agents/ceo/tasks` | mutate | general |",
  )
  assert.notEqual(oldCeoPath, doc)
  assert.ok(contractDocErrors(oldCeoPath).some((e) => e.includes("missing row: POST api/agents/ceo/tasks")))
  assert.ok(contractDocErrors(oldCeoPath).some((e) => e.includes("unexpected row: POST agents/ceo/tasks")))
  // Control: unmodified document clean.
  assert.deepEqual(contractDocErrors(doc), [])
})

test("allowlist source pin: undocumented new shape fails (Astra F2)", () => {
  const ceoCentre = readFileSync(new URL("../lib/ceo-centre.ts", import.meta.url), "utf8")
  assert.deepEqual(
    pinnedListEntries(ceoCentre, "ALLOWED_METHOD_PATHS"),
    PINNED_ALLOWED_METHOD_PATHS,
  )
  assert.deepEqual(
    pinnedListEntries(ceoCentre, "BACKEND_ABSENT_PATHS"),
    PINNED_BACKEND_ABSENT_PATHS,
  )
  // Mutation: a new forwarded shape added to the allowlist without a
  // documented row / EXPECTED / pin update is caught by the pin.
  const withNewShape = ceoCentre.replace(
    '  [["GET"], /^runs$/],',
    '  [["GET"], /^runs$/],\n  [["GET"], /^secret-shape$/],',
  )
  assert.notEqual(withNewShape, ceoCentre)
  assert.notDeepEqual(
    pinnedListEntries(withNewShape, "ALLOWED_METHOD_PATHS"),
    PINNED_ALLOWED_METHOD_PATHS,
  )
  // Mutation: widening a verb on an existing shape is likewise caught.
  const widened = ceoCentre.replace('[["GET"], /^runs$/]', '[["GET", "POST"], /^runs$/]')
  assert.notEqual(widened, ceoCentre)
  assert.notDeepEqual(
    pinnedListEntries(widened, "ALLOWED_METHOD_PATHS"),
    PINNED_ALLOWED_METHOD_PATHS,
  )
})

test("CEO rewrite exception and placeholder types match the proxy code (Astra F3)", () => {
  const route = readFileSync(
    new URL("../app/api/ai/[...path]/route.ts", import.meta.url),
    "utf8",
  )
  const rewrite = 'const upstreamPath = path === "agents/ceo/tasks" ? `/api/${path}` : `/${path}`'
  assert.equal(route.split(rewrite).length - 1, 1, "exactly one rewrite exception")
  // Numeric-only ids vs single opaque segments, as documented.
  assert.equal(isAllowedAiMethodPath("POST", "approvals/4/approve"), true)
  assert.equal(isAllowedAiMethodPath("POST", "approvals/abc/approve"), false)
  assert.equal(isAllowedAiMethodPath("PUT", "memory/3"), true)
  assert.equal(isAllowedAiMethodPath("PUT", "memory/abc"), false)
  assert.equal(isAllowedAiMethodPath("GET", "tasks/abc"), true)
  assert.equal(isAllowedAiMethodPath("GET", "tasks/a/b"), false)
  assert.equal(isAllowedAiMethodPath("GET", "agents/ceo"), true)
})

test("health guard behaviour matches the documented caveat (Astra F5)", () => {
  // HTTP status is not an input: a 200 with a degraded body is not
  // healthy, and `api` may be absent while status/database must be
  // positively healthy (trimmed, case-insensitive).
  assert.equal(backendHealthIsOk({ api: "healthy", status: "healthy", database: "healthy" }), true)
  assert.equal(backendHealthIsOk({ status: "healthy", database: "healthy" }), true)
  assert.equal(backendHealthIsOk({ status: " Healthy ", database: "HEALTHY" }), true)
  assert.equal(backendHealthIsOk({ api: "degraded", status: "healthy", database: "healthy" }), false)
  assert.equal(backendHealthIsOk({ api: "healthy", status: "degraded", database: "healthy" }), false)
  assert.equal(backendHealthIsOk({ api: "healthy", status: "healthy", database: "unavailable" }), false)
  assert.equal(backendHealthIsOk({ status: "healthy" }), false)
  assert.equal(backendHealthIsOk(null), false)
  assert.equal(backendHealthIsOk(undefined), false)
})
