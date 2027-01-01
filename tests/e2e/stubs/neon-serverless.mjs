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
// sql.transaction([...]) / sql.transaction(txn => [...]) parity:
// queries are LAZY thenable descriptors (like Neon's
// NeonQueryPromise) -- creating one executes nothing; awaiting it
// runs it standalone, passing it to transaction() runs it inside
// that transaction, in array order, between BEGIN and COMMIT
// (ROLLBACK + rethrow on any error), returning one rows array per
// query. PGlite is a single session, so transactions (and
// standalone queries) are serialised through a queue: that models
// separate Neon connections contending on the production advisory
// xact lock, where the second governance transaction's main
// statement only starts -- and snapshots -- after the first
// commits. It does not by itself prove Postgres lock-wait
// behaviour; the lock statement still runs for real inside each
// transaction. Transaction options (isolationLevel/readOnly/...)
// fail closed: production passes none.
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

// Serialises standalone queries and whole transactions on the
// single PGlite session (see header). A failed run must not poison
// the queue for later runs.
let queue = Promise.resolve()
function enqueue(run) {
  const result = queue.then(run, run)
  queue = result.then(() => {}, () => {})
  return result
}

function requireDb() {
  const db = globalThis.__e2eDb
  if (!db) throw new Error("E2E harness: disposable Postgres not initialised")
  return db
}

// Lazy query descriptor: validation errors are captured and
// surface as a rejection when awaited / transacted, never as a
// synchronous throw and never by executing early.
class StubQuery {
  constructor(text, params, error = null) {
    this.text = text
    this.params = params
    this.error = error
  }
  async executeOn(db) {
    if (this.error) throw this.error
    const result = await db.query(this.text, toValues(this.params))
    return result.rows
  }
  execute() {
    // Captured validation errors surface even with no DB installed.
    return enqueue(() => {
      if (this.error) throw this.error
      return this.executeOn(requireDb())
    })
  }
  then(onFulfilled, onRejected) {
    return this.execute().then(onFulfilled, onRejected)
  }
  catch(onRejected) {
    return this.execute().catch(onRejected)
  }
  finally(onFinally) {
    return this.execute().finally(onFinally)
  }
}

function makeQuery(text, params) {
  try {
    validateParams(params)
    return new StubQuery(text, params)
  } catch (error) {
    return new StubQuery(text, params, error)
  }
}

export function neon(_url) {
  function sql(strings, ...params) {
    if (!Array.isArray(strings) || strings.length !== params.length + 1 ||
        strings.some((part) => typeof part !== "string")) {
      return new StubQuery("", [],
        new Error("E2E harness: sql must be called as a tagged template"))
    }
    let text = strings[0]
    params.forEach((_param, i) => {
      text += `$${i + 1}` + strings[i + 1]
    })
    return makeQuery(text, params)
  }
  // Parity with @neondatabase/serverless: sql.query(text, params)
  // returns a lazy thenable of the rows array (used for the shared
  // guarded-completion and owner-governance SQL constants in
  // lib/auth-flow.ts).
  sql.query = function query(text, params = [], options) {
    if (arguments.length > 3) {
      return new StubQuery("", [],
        new Error("E2E harness: sql.query takes at most (text, params, options)"))
    }
    if (options !== undefined) {
      return new StubQuery("", [],
        new Error("E2E harness: sql.query options are not supported by the PGlite stub"))
    }
    if (typeof text !== "string" || !Array.isArray(params)) {
      return new StubQuery("", [],
        new Error("E2E harness: sql.query requires (text: string, params: array)"))
    }
    return makeQuery(text, params)
  }
  // Parity with @neondatabase/serverless transaction(): array of
  // lazy queries, or a (non-async) function receiving a query
  // function and returning that array. Runs BEGIN, each query in
  // order, COMMIT; any error ROLLBACKs and rethrows. Returns one
  // rows array per query, in order.
  sql.transaction = function transaction(queriesOrFn, options) {
    if (arguments.length > 2 || options !== undefined) {
      return Promise.reject(new Error(
        "E2E harness: sql.transaction options are not supported by the PGlite stub"))
    }
    let queries
    try {
      queries = typeof queriesOrFn === "function"
        ? queriesOrFn(sql)
        : queriesOrFn
    } catch (error) {
      return Promise.reject(error)
    }
    if (!Array.isArray(queries) ||
        queries.some((q) => !(q instanceof StubQuery))) {
      return Promise.reject(new Error(
        "E2E harness: sql.transaction requires an array of sql/sql.query descriptors"))
    }
    return enqueue(async () => {
      const db = requireDb()
      await db.query("BEGIN")
      try {
        const results = []
        for (const q of queries) results.push(await q.executeOn(db))
        await db.query("COMMIT")
        return results
      } catch (error) {
        try { await db.query("ROLLBACK") } catch { /* keep original */ }
        throw error
      }
    })
  }
  return sql
}
