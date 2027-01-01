// E2E harness stub for @neondatabase/serverless.
//
// Production code calls neon(DATABASE_URL) and uses the returned
// tagged-template `sql` function, which speaks Neon's HTTP transport.
// This stub returns a tagged-template function with the same call shape
// backed by a disposable in-process Postgres (PGlite, WASM) that the
// test installs on globalThis.__e2eDb. Every query the real
// lib/auth-server.ts issues therefore runs as real SQL against a real
// Postgres engine with the canonical migration applied — only the
// transport (Neon HTTP vs local WASM) is substituted. The DATABASE_URL
// value is never used to open a network connection.
//
// Fail closed on call shapes this harness cannot faithfully
// reproduce, so divergence is a harness error instead of silently
// dropped/garbled input: plain-string tagged-template calls,
// template/parameter count mismatch, sql.query options or extra
// arguments, sparse parameter arrays, extra properties on the
// parameter array, and parameter values PGlite would coerce
// differently (Symbol/BigInt/undefined/functions/plain objects,
// invalid Dates). Supported values: string, finite number, boolean,
// null, valid Date, and arrays of those (for ANY($n)).
function validateParam(param) {
  if (param === null) return
  if (param instanceof Date) {
    if (Object.keys(param).length !== 0) {
      throw new Error("E2E harness: Date parameters with extra properties are not supported by the PGlite stub")
    }
    if (Number.isNaN(param.getTime())) {
      throw new Error("E2E harness: invalid Date parameter is not supported by the PGlite stub")
    }
    return
  }
  if (Array.isArray(param)) {
    // Nested-array parity: sparse slots / extra properties at any
    // depth are rejected, exactly like the top-level params array.
    if (Object.keys(param).length !== param.length) {
      throw new Error("E2E harness: sparse parameter arrays and extra parameter properties are not supported by the PGlite stub")
    }
    for (let i = 0; i < param.length; i += 1) {
      if (!(i in param)) {
        throw new Error("E2E harness: sparse parameter arrays are not supported by the PGlite stub")
      }
      validateParam(param[i])
    }
    return
  }
  const kind = typeof param
  if (kind === "string" || kind === "boolean") return
  if (kind === "number" && Number.isFinite(param)) return
  throw new Error(`E2E harness: unsupported parameter type ${kind} for the PGlite stub`)
}

function validateParams(params) {
  if (!Array.isArray(params)) {
    throw new Error("E2E harness: parameters must be an array")
  }
  if (Object.keys(params).length !== params.length) {
    throw new Error("E2E harness: sparse parameter arrays and extra parameter properties are not supported by the PGlite stub")
  }
  for (let i = 0; i < params.length; i += 1) {
    if (!(i in params)) {
      throw new Error("E2E harness: sparse parameter arrays are not supported by the PGlite stub")
    }
    validateParam(params[i])
  }
}

function toValues(params) {
  return params.map((param) =>
    param instanceof Date ? param.toISOString() : param)
}

export function neon(_url) {
  async function sql(strings, ...params) {
    const db = globalThis.__e2eDb
    if (!db) throw new Error("E2E harness: disposable Postgres not initialised")
    if (!Array.isArray(strings) || strings.length !== params.length + 1 ||
        strings.some((part) => typeof part !== "string")) {
      throw new Error("E2E harness: sql must be called as a tagged template")
    }
    validateParams(params)
    let text = strings[0]
    params.forEach((_param, i) => {
      text += `$${i + 1}` + strings[i + 1]
    })
    const result = await db.query(text, toValues(params))
    return result.rows
  }
  // Parity with @neondatabase/serverless: sql.query(text, params)
  // returns the rows array (used for the shared guarded-completion
  // and owner-promotion SQL constants in lib/auth-flow.ts).
  sql.query = async function query(text, params = [], options) {
    if (arguments.length > 3) {
      throw new Error("E2E harness: sql.query takes at most (text, params, options)")
    }
    if (options !== undefined) {
      throw new Error("E2E harness: sql.query options are not supported by the PGlite stub")
    }
    if (typeof text !== "string" || !Array.isArray(params)) {
      throw new Error("E2E harness: sql.query requires (text: string, params: array)")
    }
    validateParams(params)
    const db = globalThis.__e2eDb
    if (!db) throw new Error("E2E harness: disposable Postgres not initialised")
    const result = await db.query(text, toValues(params))
    return result.rows
  }
  return sql
}
