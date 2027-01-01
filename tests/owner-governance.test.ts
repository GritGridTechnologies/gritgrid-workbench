import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  OWNER_AUDIT_QUERY_SQL, OWNER_CAP, OWNER_CHANGE_COUNTERSIGN_SQL,
  OWNER_CHANGE_INITIATE_SQL, OWNER_CHANGE_REJECT_SQL, OWNER_DEMOTION_SQL,
  OWNER_PROMOTION_SQL, LOGIN_OTP_MINT_SQL, FORGOT_RESET_MINT_SQL,
  ownerDemotionDecision, ownerPromotionDecision,
} from "../lib/auth-flow.ts"
import { CAPABILITIES, can } from "../lib/permissions.ts"
import { canDecideApproval } from "../lib/workbench-helpers.ts"

/**
 * Option C equal-owner governance: exact production SQL vs PGlite
 * with migrations 0001-0004. Owner-confirmed equal permissions;
 * GPT ratification G-Q2-1..9 still owed.
 */
const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")
let seq = 0
const id = (p: string) => `${p}-${++seq}`

async function govDb() {
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  for (const m of ["0001_auth_schema", "0002_password_reset_purpose",
    "0003_signup_email_verification", "0004_owner_promotion_audit"])
    await db.exec(read(`db/migrations/${m}.sql`))
  const seed = async (uid: string, role: string, status = "Active", mustChange = false) =>
    db.query(
      "INSERT INTO workbench_users (id,name,email,password_hash,role,status,must_change_password) VALUES ($1,$2,$3,'x',$4,$5,$6)",
      [uid, uid, `${uid.toLowerCase()}@example.test`, role, status, mustChange])
  await seed("USR-owner1", "OWNER")
  const initiate = async (actor: string, target: string, kind: string) => {
    const reqId = id("REQ")
    const row = (await db.query(OWNER_CHANGE_INITIATE_SQL,
      [reqId, id("AUD"), actor, target, kind])).rows[0] as any
    return { reqId, row }
  }
  const cool = (reqId: string) => db.query(
    "UPDATE workbench_owner_change_requests SET not_before = NOW() - interval '1 minute' WHERE id=$1", [reqId])
  const executePromote = async (actor: string, target: string, reqId: string) =>
    (await db.query(OWNER_PROMOTION_SQL, [actor, target, reqId, id("AUD")])).rows[0] as any
  const promoteFully = async (actor: string, target: string) => {
    const { reqId, row } = await initiate(actor, target, "promote")
    assert.equal(row.initiated, true)
    await cool(reqId)
    const done = await executePromote(actor, target, reqId)
    assert.equal(done.promoted, true)
    return done
  }
  const state = async (uid: string) =>
    (await db.query("SELECT role,status FROM workbench_users WHERE id=$1", [uid])).rows[0] as any
  return { db, seed, initiate, cool, executePromote, promoteFully, state }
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
    assert.deepEqual(audit.rows.map((r: any) => r.action),
      ["promote-initiated", "promote-executed"])
  } finally { await db.close() }
})

test("cap: second live promotion initiation and execution past cap fail closed", async () => {
  const { db, seed, initiate, promoteFully, state } = await govDb()
  try {
    await seed("USR-a", "MANAGER"); await seed("USR-b", "EMPLOYEE")
    const first = await initiate("USR-owner1", "USR-a", "promote")
    assert.equal(first.row.initiated, true)
    // owners(1) + live promotes(1) already reaches cap 2.
    const second = await initiate("USR-owner1", "USR-b", "promote")
    assert.equal(second.row.initiated, false)
    await db.query("UPDATE workbench_owner_change_requests SET not_before=NOW()-interval '1 minute' WHERE id=$1", [first.reqId])
    assert.equal(((await db.query(OWNER_PROMOTION_SQL,
      ["USR-owner1", "USR-a", first.reqId, id("AUD")])).rows[0] as any).promoted, true)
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
  const { db, seed, initiate, cool, promoteFully, state } = await govDb()
  try {
    await seed("USR-mgr", "MANAGER")
    await promoteFully("USR-owner1", "USR-mgr")
    await db.query("INSERT INTO workbench_sessions (id,user_id,token_hash,expires_at) VALUES ('S1','USR-owner1','h',NOW()+interval '1 hour')")
    // Promoted owner initiates demotion of the original owner:
    // identical authority, no lesser-owner rule.
    const { reqId, row } = await initiate("USR-mgr", "USR-owner1", "demote")
    assert.equal(row.initiated, true)
    // Initiator cannot countersign own request; target owner can.
    const self = (await db.query(OWNER_CHANGE_COUNTERSIGN_SQL, [reqId, id("AUD"), "USR-mgr"])).rows[0] as any
    assert.equal(self.countersigned, false)
    // Execution before countersign/cooling fails.
    await cool(reqId)
    const early = (await db.query(OWNER_DEMOTION_SQL, ["USR-mgr", "USR-owner1", reqId, id("AUD")])).rows[0] as any
    assert.equal(early.demoted, false)
    const counter = (await db.query(OWNER_CHANGE_COUNTERSIGN_SQL, [reqId, id("AUD"), "USR-owner1"])).rows[0] as any
    assert.equal(counter.countersigned, true)
    const done = (await db.query(OWNER_DEMOTION_SQL, ["USR-mgr", "USR-owner1", reqId, id("AUD")])).rows[0] as any
    assert.equal(done.demoted, true)
    assert.equal(done.revoked_sessions, 1)
    assert.deepEqual(await state("USR-owner1"), { role: "MANAGER", status: "Active" })
    assert.equal(done.owner_count, 1)
    // Last owner cannot be demoted (self or otherwise).
    const last = await initiate("USR-mgr", "USR-mgr", "demote")
    assert.equal(last.row.initiated, false)
  } finally { await db.close() }
})

test("self-demotion requires other owner countersign; veto/reject during cooling works", async () => {
  const { db, seed, initiate, cool, promoteFully, state } = await govDb()
  try {
    await seed("USR-mgr", "EMPLOYEE")
    await promoteFully("USR-owner1", "USR-mgr")
    const vetoed = await initiate("USR-owner1", "USR-mgr", "demote")
    const rej = (await db.query(OWNER_CHANGE_REJECT_SQL, [vetoed.reqId, id("AUD"), "USR-mgr"])).rows[0] as any
    assert.equal(rej.rejected, true)
    const selfReq = await initiate("USR-mgr", "USR-mgr", "demote")
    assert.equal(selfReq.row.initiated, true)
    await cool(selfReq.reqId)
    assert.equal(((await db.query(OWNER_DEMOTION_SQL, ["USR-mgr", "USR-mgr", selfReq.reqId, id("AUD")])).rows[0] as any).demoted, false)
    assert.equal(((await db.query(OWNER_CHANGE_COUNTERSIGN_SQL,
      [selfReq.reqId, id("AUD"), "USR-owner1"])).rows[0] as any).countersigned, true)
    assert.equal(((await db.query(OWNER_DEMOTION_SQL, ["USR-mgr", "USR-mgr", selfReq.reqId, id("AUD")])).rows[0] as any).demoted, true)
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
    const asOwner = await db.query(OWNER_AUDIT_QUERY_SQL, ["USR-mgr", 1])
    assert.equal(asOwner.rows.length, 1)
    const asManager = await db.query(OWNER_AUDIT_QUERY_SQL, ["USR-nobody", 50])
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
