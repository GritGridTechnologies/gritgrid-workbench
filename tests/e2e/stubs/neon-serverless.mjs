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
export function neon(_url) {
  async function sql(strings, ...params) {
    const db = globalThis.__e2eDb
    if (!db) throw new Error("E2E harness: disposable Postgres not initialised")
    let text = strings[0]
    const values = []
    params.forEach((param, i) => {
      text += `$${i + 1}` + strings[i + 1]
      values.push(param instanceof Date ? param.toISOString() : param)
    })
    const result = await db.query(text, values)
    return result.rows
  }
  // Parity with @neondatabase/serverless: sql.query(text, params)
  // returns the rows array (used for the shared guarded-completion
  // and owner-promotion SQL constants in lib/auth-flow.ts).
  // Fail closed on shapes this harness cannot faithfully reproduce:
  // a third options argument (real Neon query options would otherwise
  // be silently dropped, masking divergence) and non-array params.
  sql.query = async function query(text, params = [], options) {
    const db = globalThis.__e2eDb
    if (!db) throw new Error("E2E harness: disposable Postgres not initialised")
    if (options !== undefined) {
      throw new Error("E2E harness: sql.query options are not supported by the PGlite stub")
    }
    if (typeof text !== "string" || !Array.isArray(params)) {
      throw new Error("E2E harness: sql.query requires (text: string, params: array)")
    }
    const values = params.map((param) =>
      param instanceof Date ? param.toISOString() : param)
    const result = await db.query(text, values)
    return result.rows
  }
  return sql
}
