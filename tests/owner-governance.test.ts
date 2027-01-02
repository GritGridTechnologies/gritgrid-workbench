import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  OWNER_AUDIT_QUERY_SQL, OWNER_CAP, OWNER_CHANGE_COUNTERSIGN_SQL,
  OWNER_CHANGE_INITIATE_SQL, OWNER_CHANGE_REJECT_SQL, OWNER_DEMOTION_SQL,
  OWNER_PROMOTION_SQL, OWNER_GOVERNANCE_LOCK_SQL,
  LOGIN_OTP_MINT_SQL, FORGOT_RESET_MINT_SQL,
  ownerDemotionDecision, ownerPromotionDecision,
} from "../lib/auth-flow.ts"
import {
  canCountersign, canExecute, canReject, executeActionFor,
  governanceNotice, requestPhaseLabel, type GovernanceRequest,
} from "../lib/owner-governance-ui.ts"
import { CAPABILITIES, can } from "../lib/permissions.ts"
import { canDecideApproval } from "../lib/workbench-helpers.ts"

/**
 * Option C equal-owner governance: exact production SQL vs PGlite
 * with migrations 0001-0004. Owner-confirmed equal permissions;
 * GPT ratification G-Q2-1..9 still owed.
 *
 * Race contract (GPT P1, PR #74): every governance statement runs
 * as the SECOND statement of a transaction whose first statement
 * is OWNER_GOVERNANCE_LOCK_SQL, so under READ COMMITTED its counts
 * snapshot is taken after the advisory-lock wait. The helpers
 * below mirror lib/auth-server.ts runOwnerGovernance(); no test
 * may execute a governance statement standalone.
 */
const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")
let seq = 0
const id = (p: string) => `${p}-${++seq}`

async function govDb() {
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  for (const m of ["0001_auth_schema", "0002_password_reset_purpose",
    "0003_signup_email_verification", "0004_owner_promotion_audit",
    "0005_decision_audit_outbox", "0006_outbox_stepup_audit", "0007_outbox_event_identity", "0008_event_identity_check", "0009_reset_issuance_order"])
    await db.exec(read(`db/migrations/${m}.sql`))
  const seed = async (uid: string, role: string, status = "Active", mustChange = false) =>
    db.query(
      "INSERT INTO workbench_users (id,name,email,password_hash,role,status,must_change_password) VALUES ($1,$2,$3,'x',$4,$5,$6)",
      [uid, uid, `${uid.toLowerCase()}@example.test`, role, status, mustChange])
  await seed("USR-owner1", "OWNER")
  // Mirror runOwnerGovernance(): lock statement first, governance
  // statement second, one transaction.
  const gov = async (text: string, params: unknown[]) =>
    db.transaction(async (tx: any) => {
      await tx.query(OWNER_GOVERNANCE_LOCK_SQL)
      return (await tx.query(text, params)).rows[0] as any
    })
  const initiate = async (actor: string, target: string, kind: string) => {
    const reqId = id("REQ")
    const row = await gov(OWNER_CHANGE_INITIATE_SQL,
      [reqId, id("AUD"), actor, target, kind, id("AUD")])
    return { reqId, row }
  }
  const cool = (reqId: string) => db.query(
    "UPDATE workbench_owner_change_requests SET not_before = NOW() - interval '1 minute' WHERE id=$1", [reqId])
  const executePromote = async (actor: string, target: string, reqId: string) =>
    gov(OWNER_PROMOTION_SQL, [actor, target, reqId, id("AUD"), id("AUD")])
  const promoteFully = async (actor: string, target: string) => {
    const { reqId, row } = await initiate(actor, target, "promote")
    assert.equal(row.initiated, true)
    await cool(reqId)
    const done = await executePromote(actor, target, reqId)
    assert.equal(done.promoted, true)
    // #78 P2-2: promotion forces rotation; simulate the promoted
    // owner completing the forced reset before governing.
    const mc = await db.query(
      "SELECT must_change_password FROM workbench_users WHERE id=$1", [target])
    assert.equal((mc.rows[0] as any).must_change_password, true)
    await db.query(
      "UPDATE workbench_users SET must_change_password=FALSE WHERE id=$1", [target])
    return done
  }
  const state = async (uid: string) =>
    (await db.query("SELECT role,status FROM workbench_users WHERE id=$1", [uid])).rows[0] as any
  return { db, seed, gov, initiate, cool, executePromote, promoteFully, state }
}

test("parity: both owners identical in every capability and decision gate", () => {
  assert.equal(OWNER_CAP, 2)
  for (const cap of Object.keys(CAPABILITIES) as Array<keyof typeof CAPABILITIES>)
    assert.equal(can("OWNER", cap), true, cap)
  assert.equal(canDecideApproval("OWNER"), true)
  // Pure decisions are identity-blind: original vs promoted owner
  // (same role/status, different id) get identical outcomes.
  const target = { id: "USR-t", role: "MANAGER", status: "Active", mustChangePassword: false }
  assert.deepEqual(
    ownerPromotionDecision({ id: "USR-owner1", role: "OWNER", status: "Active" }, target, 1),
    ownerPromotionDecision({ id: "USR-promoted", role: "OWNER", status: "Active" }, target, 1))
  assert.deepEqual(
    ownerDemotionDecision({ id: "USR-owner1", role: "OWNER", status: "Active" },
      { id: "USR-promoted", role: "OWNER", status: "Active", mustChangePassword: false }, 2),
    ownerDemotionDecision({ id: "USR-promoted", role: "OWNER", status: "Active" },
      { id: "USR-owner1", role: "OWNER", status: "Active", mustChangePassword: false }, 2))
})

test("cooling-off: execution before 24h fails, after succeeds, audit atomic", async () => {
  const { db, seed, initiate, cool, executePromote, state } = await govDb()
  try {
    await seed("USR-mgr", "MANAGER")
    const { reqId, row } = await initiate("USR-owner1", "USR-mgr", "promote")
    assert.equal(row.initiated, true)
    assert.ok(new Date(row.not_before).getTime() > Date.now() + 23 * 3600_000)
    const early = await executePromote("USR-owner1", "USR-mgr", reqId)
    assert.equal(early.promoted, false)
    assert.equal((await state("USR-mgr")).role, "MANAGER")
    await cool(reqId)
    const done = await executePromote("USR-owner1", "USR-mgr", reqId)
    assert.equal(done.promoted, true)
    assert.equal(done.owner_count, 2)
    // Replay of the executed request promotes nothing again.
    assert.equal((await executePromote("USR-owner1", "USR-mgr", reqId)).promoted, false)
    const audit = await db.query(
      "SELECT action FROM workbench_owner_audit ORDER BY created_at, id")
    // Early execute is audited as a denial, in the same statement.
    assert.deepEqual(audit.rows.map((r: any) => r.action),
      ["promote-initiated", "promote-execute-denied", "promote-executed",
       "promote-execute-denied"])
  } finally { await db.close() }
})

test("cap: second live promotion initiation and execution past cap fail closed", async () => {
  const { db, seed, gov, initiate, promoteFully, state } = await govDb()
  try {
    await seed("USR-a", "MANAGER"); await seed("USR-b", "EMPLOYEE")
    const first = await initiate("USR-owner1", "USR-a", "promote")
    assert.equal(first.row.initiated, true)
    // owners(1) + live promotes(1) already reaches cap 2.
    const second = await initiate("USR-owner1", "USR-b", "promote")
    assert.equal(second.row.initiated, false)
    await db.query("UPDATE workbench_owner_change_requests SET not_before=NOW()-interval '1 minute' WHERE id=$1", [first.reqId])
    assert.equal((await gov(OWNER_PROMOTION_SQL, ["USR-owner1", "USR-a", first.reqId, id("AUD"), id("AUD")])).promoted, true)
    await db.query("UPDATE workbench_users SET must_change_password=FALSE WHERE id='USR-a'") // forced rotation completed
    // Promoted owner is equal but cap binds both symmetrically.
    for (const actor of ["USR-owner1", "USR-a"]) {
      const attempt = await initiate(actor, "USR-b", "promote")
      assert.equal(attempt.row.initiated, false, actor)
      assert.equal(attempt.row.owner_count, 2)
    }
    assert.equal((await state("USR-b")).role, "EMPLOYEE")
    void promoteFully
  } finally { await db.close() }
})

test("demotion: countersign by other owner + cooling + rotation; promoted owner initiates equally", async () => {
  const { db, seed, gov, initiate, cool, promoteFully, state } = await govDb()
  try {
    await seed("USR-mgr", "MANAGER")
    await promoteFully("USR-owner1", "USR-mgr")
    await db.query("INSERT INTO workbench_sessions (id,user_id,token_hash,expires_at) VALUES ('S1','USR-owner1','h',NOW()+interval '1 hour')")
    // Promoted owner initiates demotion of the original owner:
    // identical authority, no lesser-owner rule.
    const { reqId, row } = await initiate("USR-mgr", "USR-owner1", "demote")
    assert.equal(row.initiated, true)
    // Initiator cannot countersign own request; target owner can.
    const self = await gov(OWNER_CHANGE_COUNTERSIGN_SQL, [reqId, id("AUD"), "USR-mgr", id("AUD")])
    assert.equal(self.countersigned, false)
    // Execution before countersign/cooling fails.
    await cool(reqId)
    const early = await gov(OWNER_DEMOTION_SQL, ["USR-mgr", "USR-owner1", reqId, id("AUD"), id("AUD")])
    assert.equal(early.demoted, false)
    const counter = await gov(OWNER_CHANGE_COUNTERSIGN_SQL, [reqId, id("AUD"), "USR-owner1", id("AUD")])
    assert.equal(counter.countersigned, true)
    const done = await gov(OWNER_DEMOTION_SQL, ["USR-mgr", "USR-owner1", reqId, id("AUD"), id("AUD")])
    assert.equal(done.demoted, true)
    assert.equal(done.revoked_sessions, 1)
    assert.deepEqual(await state("USR-owner1"), { role: "MANAGER", status: "Active" })
    assert.equal(done.owner_count, 1)
    // Last owner cannot be demoted (self or otherwise).
    const last = await initiate("USR-mgr", "USR-mgr", "demote")
    assert.equal(last.row.initiated, false)
  } finally { await db.close() }
})

test("R581-1146-2 third owner cannot countersign demote-other without target consent", async () => {
  const { db, seed, gov, initiate, cool, state } = await govDb()
  try {
    // Legacy/direct-DB third owner (cap bypassed outside governance):
    // initiator owner1 demotes owner2; owner3 is neither initiator
    // nor target, so owner3 countersigning must not substitute for
    // target owner2 consent, in either direction.
    await seed("USR-owner2", "OWNER"); await seed("USR-owner3", "OWNER")
    for (const [initiator, target, third] of [
      ["USR-owner1", "USR-owner2", "USR-owner3"],
      ["USR-owner2", "USR-owner1", "USR-owner3"],
    ]) {
      const { reqId, row } = await initiate(initiator, target, "demote")
      assert.equal(row.initiated, true)
      const byThird = await gov(OWNER_CHANGE_COUNTERSIGN_SQL,
        [reqId, id("AUD"), third, id("AUD")])
      assert.equal(byThird.countersigned, false,
        `${third} cannot countersign demotion of ${target}`)
      await cool(reqId)
      // Even a directly-seeded countersigned row naming the third
      // owner must not execute without target consent.
      await db.query(
        "UPDATE workbench_owner_change_requests SET status='countersigned', countersigner_id=$1 WHERE id=$2",
        [third, reqId])
      const done = await gov(OWNER_DEMOTION_SQL,
        [initiator, target, reqId, id("AUD"), id("AUD")])
      assert.equal(done.demoted, false,
        `third-owner countersign cannot execute demotion of ${target}`)
      assert.equal((await state(target)).role, "OWNER")
      await gov(OWNER_CHANGE_REJECT_SQL, [reqId, id("AUD"), target, id("AUD")])
    }
    // Target consent still works with a third owner present, and
    // self-demotion countersigned by another owner still works.
    const consent = await initiate("USR-owner1", "USR-owner2", "demote")
    assert.equal((await gov(OWNER_CHANGE_COUNTERSIGN_SQL,
      [consent.reqId, id("AUD"), "USR-owner2", id("AUD")])).countersigned, true)
    await cool(consent.reqId)
    assert.equal((await gov(OWNER_DEMOTION_SQL,
      ["USR-owner1", "USR-owner2", consent.reqId, id("AUD"), id("AUD")])).demoted, true)
    const selfReq = await initiate("USR-owner3", "USR-owner3", "demote")
    assert.equal(selfReq.row.initiated, true)
    assert.equal((await gov(OWNER_CHANGE_COUNTERSIGN_SQL,
      [selfReq.reqId, id("AUD"), "USR-owner1", id("AUD")])).countersigned, true)
  } finally { await db.close() }
})

test("self-demotion requires other owner countersign; veto/reject during cooling works", async () => {
  const { db, seed, gov, initiate, cool, promoteFully, state } = await govDb()
  try {
    await seed("USR-mgr", "EMPLOYEE")
    await promoteFully("USR-owner1", "USR-mgr")
    const vetoed = await initiate("USR-owner1", "USR-mgr", "demote")
    const rej = await gov(OWNER_CHANGE_REJECT_SQL, [vetoed.reqId, id("AUD"), "USR-mgr", id("AUD")])
    assert.equal(rej.rejected, true)
    const selfReq = await initiate("USR-mgr", "USR-mgr", "demote")
    assert.equal(selfReq.row.initiated, true)
    await cool(selfReq.reqId)
    assert.equal((await gov(OWNER_DEMOTION_SQL, ["USR-mgr", "USR-mgr", selfReq.reqId, id("AUD"), id("AUD")])).demoted, false)
    assert.equal((await gov(OWNER_CHANGE_COUNTERSIGN_SQL, [selfReq.reqId, id("AUD"), "USR-owner1", id("AUD")])).countersigned, true)
    assert.equal((await gov(OWNER_DEMOTION_SQL, ["USR-mgr", "USR-mgr", selfReq.reqId, id("AUD"), id("AUD")])).demoted, true)
    assert.equal((await state("USR-mgr")).role, "MANAGER")
    // After demotion a fresh promotion may be initiated by the
    // remaining owner (cap has room again).
    const again = await initiate("USR-owner1", "USR-mgr", "promote")
    assert.equal(again.row.initiated, true)
  } finally { await db.close() }
})

test("audit: append-only trigger, OWNER-only bounded query", async () => {
  const { db, seed, promoteFully } = await govDb()
  try {
    await seed("USR-mgr", "MANAGER")
    await promoteFully("USR-owner1", "USR-mgr")
    await assert.rejects(db.query("UPDATE workbench_owner_audit SET action='promote-executed'"))
    await assert.rejects(db.query("DELETE FROM workbench_owner_audit"))
    const asOwner = await db.query(OWNER_AUDIT_QUERY_SQL, ["USR-mgr", 1, null, null])
    assert.equal(asOwner.rows.length, 1)
    const asManager = await db.query(OWNER_AUDIT_QUERY_SQL, ["USR-nobody", 50, null, null])
    assert.equal(asManager.rows.length, 0)
  } finally { await db.close() }
})

test("P3: login-OTP and forgot-reset mints bind snapshot password_hash", async () => {
  const { db, seed } = await govDb()
  try {
    await seed("USR-a", "EMPLOYEE")
    const future = new Date(Date.now() + 3600_000)
    assert.equal((await db.query(LOGIN_OTP_MINT_SQL,
      ["O1", "USR-a", "ch", "code", future, "EMPLOYEE", "stale-hash"])).rows.length, 0)
    assert.equal((await db.query(LOGIN_OTP_MINT_SQL,
      ["O2", "USR-a", "ch", "code", future, "EMPLOYEE", "x"])).rows.length, 1)
    assert.equal((await db.query(FORGOT_RESET_MINT_SQL,
      ["R1", "USR-a", "rh", future, "EMPLOYEE", "stale-hash"])).rows.length, 0)
    assert.equal((await db.query(FORGOT_RESET_MINT_SQL,
      ["R2", "USR-a", "rh", future, "EMPLOYEE", "x"])).rows.length, 1)
  } finally { await db.close() }
})

test("stub P3: nested sparse/extra-prop arrays and Date extra props rejected", async () => {
  const specifier = "./e2e/stubs/neon-serverless.mjs"
  const { neon } = await import(specifier) as any
  const sql = neon("postgres://unused")
  const sparse: any[] = []; sparse[1] = "a"
  await assert.rejects(sql.query("SELECT $1", [[sparse]]), /sparse|extra/)
  const extra: any = ["a"]; extra.extra = 1
  await assert.rejects(sql.query("SELECT $1", [[extra]]), /sparse|extra/)
  const dated: any = new Date(); dated.extra = 1
  await assert.rejects(sql.query("SELECT $1", [dated]), /extra properties/)
})

test("race contract: lock is a separate statement, governance SQL carries no lock CTE", () => {
  assert.equal(OWNER_GOVERNANCE_LOCK_SQL,
    "SELECT pg_advisory_xact_lock(hashtext('workbench-owner-governance'))")
  for (const sqlText of [OWNER_CHANGE_INITIATE_SQL, OWNER_CHANGE_COUNTERSIGN_SQL,
    OWNER_CHANGE_REJECT_SQL, OWNER_PROMOTION_SQL, OWNER_DEMOTION_SQL]) {
    assert.ok(!sqlText.includes("pg_advisory"), "lock must not be folded into the statement")
    assert.ok(!sqlText.includes("gov_lock"))
  }
  const server = read("lib/auth-server.ts")
  // Lock first, governance statement second, one Neon transaction:
  // the main statement snapshots only after the lock wait.
  assert.match(server,
    /sql\.transaction\(\[\s*sql\.query\(OWNER_GOVERNANCE_LOCK_SQL, \[\]\),\s*sql\.query\(text, params\),\s*\]\)/)
  assert.equal(server.match(/await runOwnerGovernance</g)?.length, 5)
  for (const name of ["OWNER_CHANGE_INITIATE_SQL", "OWNER_CHANGE_COUNTERSIGN_SQL",
    "OWNER_CHANGE_REJECT_SQL", "OWNER_PROMOTION_SQL", "OWNER_DEMOTION_SQL"])
    assert.match(server, new RegExp(`runOwnerGovernance<[^>]*>\\(\\s*sql, ${name}|runOwnerGovernance<[^>]*>\\(sql, ${name}`), name)
  // No governance statement is executed directly; the audit read is
  // the only direct OWNER_* query (read-only, needs no lock).
  assert.ok(!/sql\.query\(OWNER_(CHANGE|PROMOTION|DEMOTION)/.test(server))
  assert.equal(server.match(/sql\.query\(OWNER_AUDIT_QUERY_SQL/g)?.length, 1)
})

test("stub transaction: lazy descriptors, BEGIN/lock/main/COMMIT order, rollback on error", async () => {
  const specifier = "./e2e/stubs/neon-serverless.mjs"
  const { neon } = await import(specifier) as any
  const log: string[] = []
  ;(globalThis as any).__e2eDb = {
    query: async (text: string) => {
      log.push(text)
      if (text === "SELECT boom") throw new Error("boom")
      return { rows: [{ text }] }
    },
  }
  try {
    const sql = neon("postgres://unused")
    const lockQ = sql.query(OWNER_GOVERNANCE_LOCK_SQL, [])
    const mainQ = sql.query("SELECT main", [])
    assert.deepEqual(log, [], "creating descriptors must execute nothing")
    const results = await sql.transaction([lockQ, mainQ])
    assert.deepEqual(log, ["BEGIN", OWNER_GOVERNANCE_LOCK_SQL, "SELECT main", "COMMIT"])
    assert.deepEqual(results[1], [{ text: "SELECT main" }])
    // Function form (Neon parity) and fail-closed shapes.
    log.length = 0
    await sql.transaction((txn: any) => [txn.query(OWNER_GOVERNANCE_LOCK_SQL, []), txn`SELECT tagged`])
    assert.deepEqual(log, ["BEGIN", OWNER_GOVERNANCE_LOCK_SQL, "SELECT tagged", "COMMIT"])
    await assert.rejects(sql.transaction([sql.query("SELECT main", [])], { isolationLevel: "Serializable" }),
      /options are not supported/)
    await assert.rejects(sql.transaction([Promise.resolve([])]), /descriptors/)
    // Error in the main statement rolls the whole transaction back.
    log.length = 0
    await assert.rejects(
      sql.transaction([sql.query(OWNER_GOVERNANCE_LOCK_SQL, []), sql.query("SELECT boom", [])]),
      /boom/)
    assert.deepEqual(log, ["BEGIN", OWNER_GOVERNANCE_LOCK_SQL, "SELECT boom", "ROLLBACK"])
    // Standalone await still executes (existing call shape).
    assert.deepEqual(await sql.query("SELECT solo", []), [{ text: "SELECT solo" }])
  } finally { delete (globalThis as any).__e2eDb }
})

test("concurrent execution: cap-2 and last-owner hold when the second transaction waits", async () => {
  // PGlite is a single session, so true multi-connection lock-wait
  // cannot run here; the stub serialises whole transactions the
  // way separate Neon connections contending on the advisory xact
  // lock behave (second main statement starts/snapshots only after
  // the first commits), and the real lock statement runs inside
  // each transaction. The gate proves the second transaction does
  // not begin while the first is mid-main-statement.
  const specifier = "./e2e/stubs/neon-serverless.mjs"
  const { neon } = await import(specifier) as any
  const label = (text: string) =>
    text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK" ? text
    : text === OWNER_GOVERNANCE_LOCK_SQL ? "lock" : "main"
  const insertRequest = (db: any, reqId: string, kind: string, initiator: string,
    target: string, status: string, countersigner: string | null) =>
    db.query(
      `INSERT INTO workbench_owner_change_requests
         (id, kind, initiator_id, target_id, countersigner_id, status, not_before, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6, NOW() - interval '1 minute', NOW() + interval '1 day')`,
      [reqId, kind, initiator, target, countersigner, status])

  // Cap: two cooled promotion requests (seeded directly, as if both
  // were initiated before either executed) race to execute.
  {
    const { db, seed } = await govDb()
    try {
      await seed("USR-a", "MANAGER"); await seed("USR-b", "MANAGER")
      await insertRequest(db, "REQ-pa", "promote", "USR-owner1", "USR-a", "pending", null)
      await insertRequest(db, "REQ-pb", "promote", "USR-owner1", "USR-b", "pending", null)
      const log: string[] = []
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      let gated = false
      ;(globalThis as any).__e2eDb = {
        query: async (text: string, params: unknown[]) => {
          log.push(label(text))
          if (label(text) === "main" && !gated) { gated = true; await gate }
          return db.query(text, params)
        },
      }
      const sql = neon("postgres://unused")
      const run = (target: string, reqId: string) => sql.transaction([
        sql.query(OWNER_GOVERNANCE_LOCK_SQL, []),
        sql.query(OWNER_PROMOTION_SQL, ["USR-owner1", target, reqId, id("AUD"), id("AUD")]),
      ])
      const first = run("USR-a", "REQ-pa")
      const second = run("USR-b", "REQ-pb")
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.deepEqual(log, ["BEGIN", "lock", "main"],
        "second transaction must not start while the first holds the lock")
      release()
      const [r1, r2] = await Promise.all([first, second])
      assert.deepEqual(log,
        ["BEGIN", "lock", "main", "COMMIT", "BEGIN", "lock", "main", "COMMIT"])
      assert.equal(r1[1][0].promoted, true)
      assert.equal(r2[1][0].promoted, false, "cap-2: second promotion sees owner_count=2")
      const owners = await db.query(
        "SELECT COUNT(*)::int AS n FROM workbench_users WHERE role='OWNER' AND status='Active'")
      assert.equal((owners.rows[0] as any).n, 2)
    } finally { delete (globalThis as any).__e2eDb; await db.close() }
  }

  // Last owner: both owners race to demote each other (both
  // countersigned + cooled); exactly one demotion may execute.
  {
    const { db, seed } = await govDb()
    try {
      await seed("USR-owner2", "OWNER")
      await insertRequest(db, "REQ-d1", "demote", "USR-owner2", "USR-owner1", "countersigned", "USR-owner1")
      await insertRequest(db, "REQ-d2", "demote", "USR-owner1", "USR-owner2", "countersigned", "USR-owner2")
      ;(globalThis as any).__e2eDb = db
      const sql = neon("postgres://unused")
      const run = (actor: string, target: string, reqId: string) => sql.transaction([
        sql.query(OWNER_GOVERNANCE_LOCK_SQL, []),
        sql.query(OWNER_DEMOTION_SQL, [actor, target, reqId, id("AUD"), id("AUD")]),
      ])
      const [r1, r2] = await Promise.all([
        run("USR-owner2", "USR-owner1", "REQ-d1"),
        run("USR-owner1", "USR-owner2", "REQ-d2"),
      ])
      assert.deepEqual([r1[1][0].demoted, r2[1][0].demoted].sort(), [false, true])
      const owners = await db.query(
        "SELECT COUNT(*)::int AS n FROM workbench_users WHERE role='OWNER' AND status='Active'")
      assert.equal((owners.rows[0] as any).n, 1, "never below one owner")
    } finally { delete (globalThis as any).__e2eDb; await db.close() }
  }
})

// Lane B UI wiring: pure governance helpers mirror the server rules
// (cooling-off, countersign by the non-initiator, either-owner
// execution), and the pending
// page source pins the step-up / active-first contract.
const NOW = Date.parse("2027-01-03T00:00:00Z")
const govRequest = (over: Partial<GovernanceRequest> = {}): GovernanceRequest => ({
  id: "REQ-1", kind: "promote", initiator_id: "USR-owner1",
  target_id: "USR-target", countersigner_id: null, status: "pending",
  not_before: "2027-01-02T00:00:00Z", expires_at: "2027-01-08T00:00:00Z",
  created_at: "2027-01-01T00:00:00Z", ...over,
})

test("UI governance: execute only after cooling-off, before expiry, right status", () => {
  assert.equal(canExecute(govRequest(), NOW), true)
  assert.equal(executeActionFor(govRequest()), "execute-promotion")
  // Still cooling off.
  assert.equal(canExecute(govRequest({ not_before: "2027-01-04T00:00:00Z" }), NOW), false)
  // Expired.
  assert.equal(canExecute(govRequest({ expires_at: "2027-01-02T00:00:00Z" }), NOW), false)
  // Demotion must be countersigned first; promotion has no countersign step.
  const demote = govRequest({ kind: "demote" })
  assert.equal(canExecute(demote, NOW), false)
  assert.equal(executeActionFor(demote), null)
  const countersigned = govRequest({ kind: "demote", status: "countersigned", countersigner_id: "USR-owner2" })
  assert.equal(canExecute(countersigned, NOW), true)
  assert.equal(executeActionFor(countersigned), "execute-demotion")
  for (const status of ["rejected", "executed", "bogus"])
    assert.equal(canExecute(govRequest({ status }), NOW), false, status)
})

test("UI governance: countersign is demote-only, pending, unexpired; reject clears live incl. expired", () => {
  assert.equal(canCountersign(govRequest({ kind: "demote" }), NOW), true)
  assert.equal(canCountersign(govRequest(), NOW), false)
  assert.equal(canCountersign(govRequest({ kind: "demote", status: "countersigned" }), NOW), false)
  assert.equal(canCountersign(govRequest({ kind: "demote", expires_at: "2027-01-02T00:00:00Z" }), NOW), false)
  assert.equal(canReject(govRequest()), true)
  assert.equal(canReject(govRequest({ status: "countersigned" })), true)
  assert.equal(canReject(govRequest({ expires_at: "2027-01-02T00:00:00Z" })), true)
  for (const status of ["rejected", "executed", "bogus"])
    assert.equal(canReject(govRequest({ status })), false, status)
})

test("UI governance: actor-aware execute/countersign hiding with GET actorId", () => {
  // Either owner may execute (equal-owner parity), initiator or not.
  assert.equal(canExecute(govRequest(), NOW, "USR-owner1"), true)
  assert.equal(canExecute(govRequest(), NOW, "USR-owner2"), true)
  // Countersign: only the owner who did not initiate.
  const demote = govRequest({ kind: "demote" })
  assert.equal(canCountersign(demote, NOW, "USR-owner2"), true)
  assert.equal(canCountersign(demote, NOW, "USR-owner1"), false)
  // Unknown actor (older payload): advisory true, server authoritative.
  assert.equal(canExecute(govRequest(), NOW, null), true)
  assert.equal(canCountersign(demote, NOW, null), true)
})

test("UI governance: phase and notice copy never claims a change took effect early", () => {
  assert.match(requestPhaseLabel(govRequest({ not_before: "2027-01-04T00:00:00Z" }), NOW), /Cooling off/)
  assert.match(requestPhaseLabel(govRequest({ kind: "demote" }), NOW), /Awaiting countersign by the owner who did not initiate/)
  assert.match(requestPhaseLabel(govRequest(), NOW), /has not taken effect yet/)
  assert.match(requestPhaseLabel(govRequest({ expires_at: "2027-01-02T00:00:00Z" }), NOW), /Expired/)
  const initiated = governanceNotice("promote-owner",
    { notBefore: "2027-01-04T00:00:00Z", expiresAt: "2027-01-10T00:00:00Z", emailsSent: 0, emailRecipients: 2 },
    "Target (target@example.test)")
  assert.match(initiated, /do not have owner access yet/)
  assert.match(initiated, /No notification email could be sent/)
  assert.doesNotMatch(initiated, /now has owner access/)
  const executed = governanceNotice("execute-promotion",
    { emailsSent: 2, emailRecipients: 2 }, "Target (target@example.test)")
  assert.match(executed, /now has owner access/)
  assert.match(executed, /Notification emails sent: 2 of 2/)
  assert.match(governanceNotice("demote-owner", {}, "Owner (o@example.test)"), /still an owner/)
  assert.match(governanceNotice("reject-owner-change", {}, "Owner (o@example.test)"), /will not take effect/)
})

test("UI governance: pending page wires step-up, all six actions, active-first", () => {
  const src = read("app/pending/page.tsx") + read("lib/owner-governance-ui.ts")
  for (const action of [
    "promote-owner", "execute-promotion", "demote-owner",
    "execute-demotion", "countersign-owner-change", "reject-owner-change",
  ]) assert.match(src, new RegExp(action), action)
  assert.match(src, /stepUpPassword/)
  assert.match(src, /type="password"/)
  // Cleared after every attempt; never persisted or logged.
  assert.match(src, /setStepUpPassword\(""\)/)
  assert.doesNotMatch(src, /localStorage|sessionStorage|console\./)
  // Pending is not promotable: no direct approve-as-owner path remains.
  assert.doesNotMatch(src, /Approve as owner/)
  assert.match(src, /Pending accounts cannot be promoted to owner directly/)
  assert.match(src, /governance/)
})

test("either-owner execution + direction-swapped parity + denial audit + audit cursor", async () => {
  const { db, seed, gov, initiate, cool, promoteFully, state } = await govDb()
  try {
    await seed("USR-mgr", "MANAGER")
    await promoteFully("USR-owner1", "USR-mgr") // owners: owner1 + mgr
    // Direction swap A: owner1 initiates demotion of mgr, mgr
    // countersigns (target consent), mgr (non-initiator) executes.
    const a = await initiate("USR-owner1", "USR-mgr", "demote")
    assert.equal(a.row.initiated, true)
    await cool(a.reqId)
    // Execute before countersign: denied and audited.
    assert.equal((await gov(OWNER_DEMOTION_SQL,
      ["USR-mgr", "USR-mgr", a.reqId, id("AUD"), id("AUD")])).demoted, false)
    assert.equal((await gov(OWNER_CHANGE_COUNTERSIGN_SQL,
      [a.reqId, id("AUD"), "USR-mgr", id("AUD")])).countersigned, true)
    assert.equal((await gov(OWNER_DEMOTION_SQL,
      ["USR-mgr", "USR-mgr", a.reqId, id("AUD"), id("AUD")])).demoted, true)
    assert.deepEqual(await state("USR-mgr"), { role: "MANAGER", status: "Active" })
    // Direction swap B: remaining owner re-promotes; execution by
    // the initiator still works, then mgr initiates demotion of
    // owner1 and owner1 (non-initiator) executes it.
    await promoteFully("USR-owner1", "USR-mgr")
    const b = await initiate("USR-mgr", "USR-owner1", "demote")
    assert.equal(b.row.initiated, true)
    await cool(b.reqId)
    assert.equal((await gov(OWNER_CHANGE_COUNTERSIGN_SQL,
      [b.reqId, id("AUD"), "USR-owner1", id("AUD")])).countersigned, true)
    assert.equal((await gov(OWNER_DEMOTION_SQL,
      ["USR-owner1", "USR-owner1", b.reqId, id("AUD"), id("AUD")])).demoted, true)
    assert.deepEqual(await state("USR-owner1"), { role: "MANAGER", status: "Active" })
    // Denials audited with actor named; cursor pages without loss.
    const denials = await db.query(
      "SELECT actor_id, action FROM workbench_owner_audit WHERE action LIKE '%-denied'")
    assert.ok(denials.rows.length >= 1)
    assert.ok(denials.rows.every((r: any) => r.actor_id))
    const page1 = await db.query(OWNER_AUDIT_QUERY_SQL, ["USR-mgr", 2, null, null])
    assert.equal(page1.rows.length, 2)
    const last = page1.rows[1] as any
    const page2 = await db.query(OWNER_AUDIT_QUERY_SQL,
      ["USR-mgr", 50, last.created_at, last.id])
    const ids = [...page1.rows, ...page2.rows].map((r: any) => r.id)
    assert.equal(new Set(ids).size, ids.length, "cursor pages never repeat rows")
    const total = await db.query("SELECT COUNT(*)::int AS n FROM workbench_owner_audit")
    assert.equal(ids.length, (total.rows[0] as any).n, "cursor pages cover all audit")
  } finally { await db.close() }
})
