import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"
import { isAllowedAiMethodPath, isAllowedAiPath } from "../lib/ceo-centre.ts"
import {
  canDecideApproval,
  canMutate,
  isApprovalDecisionRequest,
  proxyAuthRoles,
  selectBackendTokenKind,
  type WorkbenchRole,
} from "../lib/workbench-helpers.ts"

/**
 * Server-side role-gating proof for the Techie submit proxy (PR #14).
 * These exercise the exact pure helpers the proxy route
 * (app/api/ai/[...path]/route.ts) calls before attaching the server-side
 * backend credential: isAllowedAiPath (allowlist) then
 * proxyAuthRoles + requireRole (session role check, fail-closed 401/403).
 * Pending/unverified/rejected users can never hold a session
 * (getSession requires status='Active'), so they reach requireRole with
 * no session and get 401 before any upstream call.
 */

const TECHIE = "orchestrator/techie/run"
const ALL_ROLES: WorkbenchRole[] = ["OWNER", "MANAGER", "EMPLOYEE"]

test("Techie submit: POST requires OWNER/MANAGER session server-side", () => {
  assert.equal(isAllowedAiPath(TECHIE), false) // backend-absent, denied pre-upstream
  assert.deepEqual(proxyAuthRoles("POST", TECHIE), ["OWNER", "MANAGER"])
  // EMPLOYEE (and any non-listed role) is refused by requireRole -> 403.
  assert.equal(proxyAuthRoles("POST", TECHIE)?.includes("EMPLOYEE"), false)
  // No public/anonymous path: roles are never null for Techie submit.
  assert.notEqual(proxyAuthRoles("POST", TECHIE), null)
  assert.notEqual(proxyAuthRoles("post", TECHIE), null)
})

test("Techie submit: non-POST methods never get read/public treatment", () => {
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    assert.deepEqual(proxyAuthRoles(method, TECHIE), ["OWNER", "MANAGER"], method)
  }
  // Route denies every Techie call pre-upstream (backend-absent while
  // orchestrator paused); no verb is admitted for this path.
  assert.equal(isAllowedAiMethodPath("POST", TECHIE), false)
  for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
    assert.equal(isAllowedAiMethodPath(method, TECHIE), false, method)
  }
})

test("approved-run is not admitted through the proxy at all", () => {
  for (const bad of [
    "orchestrator/techie/approved-run",
    "orchestrator/techie/run/extra",
    "orchestrator/techie",
    "Orchestrator/techie/run",
    "orchestrator%2Ftechie%2Frun",
    "orchestrator/techie/run ",
  ]) {
    assert.equal(isAllowedAiPath(bad), false, bad)
  }
})

test("approval decisions stay OWNER-only; Techie submit never selects approver token", () => {
  assert.deepEqual(proxyAuthRoles("POST", "approvals/1/approve"), ["OWNER"])
  assert.deepEqual(proxyAuthRoles("POST", "approvals/1/reject"), ["OWNER"])
  assert.equal(isApprovalDecisionRequest("POST", TECHIE), false)
  assert.equal(selectBackendTokenKind("POST", TECHIE), "general")
  for (const role of ALL_ROLES) {
    assert.equal(canDecideApproval(role), role === "OWNER", role)
  }
  assert.equal(canDecideApproval(null), false)
  assert.equal(canDecideApproval(undefined), false)
})

test("mutation gating is fail-closed for missing/unknown roles", () => {
  assert.equal(canMutate("OWNER"), true)
  assert.equal(canMutate("MANAGER"), true)
  assert.equal(canMutate("EMPLOYEE"), false)
  assert.equal(canMutate(null), false)
  assert.equal(canMutate(undefined), false)
})

test("proxy route enforces allowlist + requireRole before upstream, fail-closed", () => {
  const route = readFileSync(
    new URL("../app/api/ai/[...path]/route.ts", import.meta.url),
    "utf8",
  )
  assert.match(route, /const authRoles = proxyAuthRoles\(request\.method, path\)/)
  // Auth failure returns the AuthError status (401 no session / 403 wrong
  // role); unexpected auth errors fail closed as 503, never proxy.
  assert.match(route, /error instanceof AuthError/)
  assert.match(route, /status: 503/)
})

/**
 * P2-2 AST ordering pin (Astra R159/R165 H1): parse the proxy route
 * with the TypeScript compiler API and prove structurally — not by
 * substring position, which matched the import line — that the
 * backend-absent, allowlist, method and query guards run, in order,
 * before requireRole and before the upstream proxyAiRequest call,
 * with exact conditions/arguments, import bindings, no shadowing,
 * a const path, return branches, and only the canonically rebuilt
 * query search forwarded. Mutated sources below must all fail.
 */
const GUARD_NAMES = [
  "isBackendAbsentAiPath",
  "isAllowedAiPath",
  "isAllowedAiMethodPath",
  "validateProxyQuery",
  "requireRole",
  "proxyAiRequest",
] as const

function routeOrderingErrors(source: string): string[] {
  const errors: string[] = []
  const sf = ts.createSourceFile("route.ts", source, ts.ScriptTarget.Latest, true)
  const imported = new Map<string, string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const bindings = stmt.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) imported.set(el.name.text, stmt.moduleSpecifier.text)
    }
  }
  const expectedImports: Record<string, string> = {
    isBackendAbsentAiPath: "@/lib/ceo-centre",
    isAllowedAiPath: "@/lib/ceo-centre",
    isAllowedAiMethodPath: "@/lib/ceo-centre",
    validateProxyQuery: "@/lib/ceo-centre",
    requireRole: "@/lib/auth-server",
    proxyAiRequest: "@/lib/ai/client",
  }
  for (const [name, mod] of Object.entries(expectedImports)) {
    if (imported.get(name) !== mod) errors.push(`${name} not imported from ${mod}`)
  }
  const handler = sf.statements.find(
    (stmt): stmt is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(stmt) && stmt.name?.text === "handle",
  )
  if (!handler?.body) return [...errors, "handle function missing"]
  // No shadowing of guard names at top level or inside the handler.
  const guardSet = new Set<string>(GUARD_NAMES)
  const checkShadow = (node: ts.Node): void => {
    if (
      (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) &&
      node.name && ts.isIdentifier(node.name) && guardSet.has(node.name.text) &&
      node !== handler
    ) {
      errors.push(`guard name shadowed: ${node.name.text}`)
    }
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && guardSet.has(node.name.text)) {
      errors.push(`guard name shadowed by parameter: ${node.name.text}`)
    }
    node.forEachChild(checkShadow)
  }
  for (const stmt of sf.statements) if (!ts.isImportDeclaration(stmt)) checkShadow(stmt)
  // Collect calls in the handler, excluding nested function bodies.
  const calls: ts.CallExpression[] = []
  const ifs: ts.IfStatement[] = []
  let searchAccesses = 0
  const visit = (node: ts.Node): void => {
    if (
      node !== handler.body &&
      (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node))
    ) {
      return
    }
    if (ts.isCallExpression(node)) calls.push(node)
    if (ts.isIfStatement(node)) ifs.push(node)
    if (
      ts.isPropertyAccessExpression(node) && node.name.text === "search" &&
      ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "nextUrl"
    ) searchAccesses += 1
    node.forEachChild(visit)
  }
  visit(handler.body)
  const byName = (name: string) =>
    calls.filter((c) => ts.isIdentifier(c.expression) && c.expression.text === name)
  let previousPos = -1
  for (const name of GUARD_NAMES) {
    const found = byName(name)
    if (found.length !== 1) {
      errors.push(`${name} called ${found.length} times, expected exactly once`)
      continue
    }
    if (found[0].getStart() <= previousPos) errors.push(`${name} out of order`)
    previousPos = found[0].getStart()
  }
  const guardIf = (name: string): ts.IfStatement | undefined =>
    ifs.find((stmt) => {
      let hit = false
      const scan = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
          node.expression.text === name
        ) hit = true
        node.forEachChild(scan)
      }
      scan(stmt.expression)
      return hit
    })
  const expectGuard = (
    name: string,
    negated: boolean,
    expectedArgs: string[],
  ): void => {
    const stmt = guardIf(name)
    if (!stmt) {
      errors.push(`${name} guard if missing`)
      return
    }
    let condition: ts.Expression = stmt.expression
    if (negated) {
      if (
        !ts.isPrefixUnaryExpression(condition) ||
        condition.operator !== ts.SyntaxKind.ExclamationToken
      ) {
        errors.push(`${name} guard condition is not an exact negation`)
        return
      }
      condition = condition.operand
    }
    if (
      !ts.isCallExpression(condition) || !ts.isIdentifier(condition.expression) ||
      condition.expression.text !== name
    ) {
      errors.push(`${name} guard condition is not the exact call`)
      return
    }
    const args = condition.arguments.map((arg) => arg.getText())
    if (JSON.stringify(args) !== JSON.stringify(expectedArgs)) {
      errors.push(`${name} guard arguments ${JSON.stringify(args)} != ${JSON.stringify(expectedArgs)}`)
    }
    if (
      !ts.isBlock(stmt.thenStatement) ||
      !stmt.thenStatement.statements.some((s) => ts.isReturnStatement(s))
    ) {
      errors.push(`${name} guard then-branch does not return`)
    }
  }
  expectGuard("isBackendAbsentAiPath", false, ["path"])
  expectGuard("isAllowedAiPath", true, ["path"])
  expectGuard("isAllowedAiMethodPath", true, ["request.method", "path"])
  // Query validator: const query = validateProxyQuery(...exact args),
  // then if (!query.ok) { return ... }.
  let queryDecl: ts.VariableDeclaration | undefined
  let pathDeclCount = 0
  const scanDecls = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (node.name.text === "query") queryDecl = node
      if (node.name.text === "path") {
        pathDeclCount += 1
        const list = node.parent
        if (!ts.isVariableDeclarationList(list) || (list.flags & ts.NodeFlags.Const) === 0) {
          errors.push("path is not a const declaration")
        }
      }
    }
    node.forEachChild(scanDecls)
  }
  scanDecls(handler.body)
  if (pathDeclCount !== 1) errors.push(`path declared ${pathDeclCount} times`)
  const queryInit = queryDecl?.initializer
  if (
    !queryInit || !ts.isCallExpression(queryInit) ||
    !ts.isIdentifier(queryInit.expression) ||
    queryInit.expression.text !== "validateProxyQuery" ||
    JSON.stringify(queryInit.arguments.map((a) => a.getText())) !==
      JSON.stringify(["request.method", "path", "request.nextUrl.search"])
  ) {
    errors.push("query is not the exact validateProxyQuery call")
  }
  const queryIf = ifs.find(
    (stmt) =>
      ts.isPrefixUnaryExpression(stmt.expression) &&
      stmt.expression.operator === ts.SyntaxKind.ExclamationToken &&
      ts.isPropertyAccessExpression(stmt.expression.operand) &&
      stmt.expression.operand.getText() === "query.ok",
  )
  if (
    !queryIf || !ts.isBlock(queryIf.thenStatement) ||
    !queryIf.thenStatement.statements.some((s) => ts.isReturnStatement(s))
  ) {
    errors.push("if (!query.ok) return guard missing")
  }
  // requireRole awaited; upstream forwards canonical query.search only.
  const requireRoleCall = byName("requireRole")[0]
  if (requireRoleCall && !ts.isAwaitExpression(requireRoleCall.parent)) {
    errors.push("requireRole is not awaited")
  }
  const proxyCall = byName("proxyAiRequest")[0]
  const firstArg = proxyCall?.arguments[0]?.getText() ?? ""
  if (!firstArg.includes("query.search") || firstArg.includes("nextUrl.search")) {
    errors.push("upstream path does not use canonical query.search exclusively")
  }
  // Raw nextUrl.search is read exactly twice: decision check + validator input.
  if (searchAccesses !== 2) errors.push(`raw nextUrl.search accesses ${searchAccesses}, expected 2`)
  return errors
}

test("proxy route AST pin: guards precede auth and upstream, canonical search only", () => {
  const route = readFileSync(
    new URL("../app/api/ai/[...path]/route.ts", import.meta.url),
    "utf8",
  )
  assert.deepEqual(routeOrderingErrors(route), [])
})

test("proxy route AST pin: ordering/guard mutants all fail", () => {
  const route = readFileSync(
    new URL("../app/api/ai/[...path]/route.ts", import.meta.url),
    "utf8",
  )
  const methodGuardStart = route.indexOf("  if (!isAllowedAiMethodPath")
  const methodGuardEnd = route.indexOf("  if (isMutationMethod", methodGuardStart)
  const methodGuard = route.slice(methodGuardStart, methodGuardEnd)
  const mutants: Array<[string, string]> = [
    [
      "method guard moved after auth",
      route
        .replace(methodGuard, "")
        .replace("  try {\n    if (request.signal", `${methodGuard}  try {\n    if (request.signal`),
    ],
    ["dropped negation", route.replace("if (!isAllowedAiPath(path))", "if (isAllowedAiPath(path))")],
    [
      "guard defeated with && false",
      route.replace(
        "if (!isAllowedAiMethodPath(request.method, path))",
        "if (!isAllowedAiMethodPath(request.method, path) && false)",
      ),
    ],
    [
      "comment spoof with real guard removed",
      route.replace(
        "if (!isAllowedAiPath(path)) {",
        "if (false) { // !isAllowedAiPath(path) await requireRole proxyAiRequest(",
      ),
    ],
    [
      "empty then-branch",
      route.replace(
        'return NextResponse.json({ detail: "AI endpoint is not available" }, { status: 404, headers: { ...noStore, "X-Workbench-Pre-Forward": "route-not-allowed" } })',
        "",
      ),
    ],
    [
      "constant guard arguments",
      route.replace(
        "isAllowedAiMethodPath(request.method, path)",
        'isAllowedAiMethodPath("GET", path)',
      ),
    ],
    [
      "shadowed guard import",
      route.replace(
        "async function handle(",
        "const isAllowedAiPath = (_p: string) => true\nasync function handle(",
      ),
    ],
    [
      "second guard call",
      route.replace(
        "  const authRoles = proxyAuthRoles",
        "  if (!isAllowedAiPath(path)) { return NextResponse.json({ detail: \"x\" }, { status: 404 }) }\n  const authRoles = proxyAuthRoles",
      ),
    ],
    ["path reassigned (let)", route.replace("const path = segments", "let path = segments")],
    [
      "raw search forwarded",
      route.replace("`${upstreamPath}${query.search}`", "`${upstreamPath}${request.nextUrl.search}`"),
    ],
    [
      "query validator removed",
      route.replace(
        "validateProxyQuery(request.method, path, request.nextUrl.search)",
        '({ ok: true, search: "" } as const)',
      ),
    ],
    [
      "query guard condition weakened",
      route.replace("if (!query.ok)", "if (!query.ok && false)"),
    ],
  ]
  for (const [name, mutant] of mutants) {
    assert.notEqual(mutant, route, `${name}: mutation did not apply`)
    assert.ok(routeOrderingErrors(mutant).length > 0, `${name}: mutant must fail the pin`)
  }
})
