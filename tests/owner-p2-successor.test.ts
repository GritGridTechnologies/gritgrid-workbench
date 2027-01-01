import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  NOTIFICATION_OUTBOX_CLAIM_SQL, OWNER_CHANGE_COUNTERSIGN_SQL,
  OWNER_CHANGE_INITIATE_SQL, OWNER_DEMOTION_SQL, OWNER_GOVERNANCE_LOCK_SQL,
  OWNER_PROMOTION_SQL, stepUpPasswordAcceptable,
} from "../lib/auth-flow.ts"
// @ts-expect-error plain-JS helper shared with operator scripts
import { BOOTSTRAP_FIRST_OWNER_INSERT_SQL, validateBootstrapPassword } from "../scripts/owner-provisioning.mjs"

/**
 * gritgrid-workbench #78 successor: Astra formal 6585380133 P2 1-5
 * (+ legacy approve P3). Exact production SQL vs PGlite, governance
 * statements second after the advisory lock, mirroring
 * runOwnerGovernance(). Direction-swapped owner1<->owner2 cases.
 */
const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")
let seq = 0
const id = (p: string) => `${p}-${++seq}`

async function govDb() {
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  for (const m of ["0001_auth_schema", "0002_password_reset_purpose",
    "0003_signup_email_verification", "0004_owner_promotion_audit",
    "0005_decision_audit_outbox"])
    await db.exec(read(`db/migrations/${m}.sql`))
  const seed = async (uid: string, role: string) => db.query(
    "INSERT INTO workbench_users (id,name,email,password_hash,role,status,must_change_password) VALUES ($1,$2,$3,'x',$4,'Active',FALSE)",
    [uid, uid, `${uid.toLowerCase()}@example.test`, role])
  await seed("USR-owner1", "OWNER")
  await seed("USR-owner2", "OWNER")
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
    "UPDATE workbench_owner_change_requests SET not_before=NOW()-interval '1 minute' WHERE id=$1", [reqId])
  const user = async (uid: string) => (await db.query(
    "SELECT role,status,must_change_password FROM workbench_users WHERE id=$1", [uid])).rows[0] as any
  return { db, seed, gov, initiate, cool, user }
}

test("P2-1 duplicate live demotion refused cleanly, both directions", async () => {
  const { db, initiate } = await govDb()
  try {
    for (const [actor, target] of [["USR-owner1", "USR-owner2"], ["USR-owner2", "USR-owner1"]]) {
      const first = await initiate(actor, target, "demote")
      assert.equal(first.row.initiated, true, `${actor}->${target}`)
      // Duplicate must refuse (initiated=false + denial audit), never
      // throw on the live-target unique index.
      const dup = await initiate(actor, target, "demote")
      assert.equal(dup.row.initiated, false, `duplicate ${actor}->${target}`)
      const dupSelf = await initiate(target, target, "demote")
      assert.equal(dupSelf.row.initiated, false, "self duplicate also refused")
      await db.query("UPDATE workbench_owner_change_requests SET status='rejected' WHERE id=$1", [first.reqId])
    }
    const live = await db.query(
      "SELECT COUNT(*)::int AS n FROM workbench_owner_change_requests WHERE status IN ('pending','countersigned')")
    assert.equal((live.rows[0] as any).n, 0)
  } finally { await db.close() }
})

test("P2-1 sibling live requests die on execution; stale countersigned cannot execute after re-promotion", async () => {
  const { db, gov, initiate, cool, user } = await govDb()
  try {
    // Simulate seeded/pre-index siblings by dropping the unique index
    // in this disposable DB only; production SQL must still clean up.
    await db.exec("DROP INDEX workbench_owner_change_live_target_idx")
    const a = await initiate("USR-owner1", "USR-owner2", "demote")
    const b = await initiate("USR-owner1", "USR-owner2", "demote")
    assert.equal(a.row.initiated, true)
    // With the index dropped the SQL guard alone still refuses dupes.
    assert.equal(b.row.initiated, false)
    // Seed a countersigned sibling directly (legacy data shape).
    await db.query(
      `INSERT INTO workbench_owner_change_requests
       (id,kind,initiator_id,target_id,countersigner_id,status,not_before,expires_at)
       VALUES ('REQ-stale','demote','USR-owner1','USR-owner2','USR-owner2',
               'countersigned',NOW()-interval '1 minute',NOW()+interval '1 day')`)
    await cool(a.reqId)
    assert.equal((await gov(OWNER_CHANGE_COUNTERSIGN_SQL,
      [a.reqId, id("AUD"), "USR-owner2", id("AUD")])).countersigned, true)
    assert.equal((await gov(OWNER_DEMOTION_SQL,
      ["USR-owner1", "USR-owner2", a.reqId, id("AUD"), id("AUD")])).demoted, true)
    const stale = await db.query(
      "SELECT status FROM workbench_owner_change_requests WHERE id='REQ-stale'")
    assert.equal((stale.rows[0] as any).status, "rejected", "sibling rejected on execution")
    // Re-promote owner2 (rotation cleared as after forced reset),
    // then the stale countersigned request must not demote again.
    const p = await initiate("USR-owner1", "USR-owner2", "promote")
    assert.equal(p.row.initiated, true)
    await cool(p.reqId)
    assert.equal((await gov(OWNER_PROMOTION_SQL,
      ["USR-owner1", "USR-owner2", p.reqId, id("AUD"), id("AUD")])).promoted, true)
    await db.query("UPDATE workbench_users SET must_change_password=FALSE WHERE id='USR-owner2'")
    assert.equal((await gov(OWNER_DEMOTION_SQL,
      ["USR-owner1", "USR-owner2", "REQ-stale", id("AUD"), id("AUD")])).demoted, false)
    assert.equal((await user("USR-owner2")).role, "OWNER")
  } finally { await db.close() }
})

test("P2-1 countersign/execute refuse when initiator or countersigner is no longer an owner", async () => {
  const { db, gov, initiate, cool } = await govDb()
  try {
    const a = await initiate("USR-owner1", "USR-owner2", "demote")
    await cool(a.reqId)
    await db.query("UPDATE workbench_users SET role='MANAGER' WHERE id='USR-owner1'")
    assert.equal((await gov(OWNER_CHANGE_COUNTERSIGN_SQL,
      [a.reqId, id("AUD"), "USR-owner2", id("AUD")])).countersigned, false,
      "initiator no longer owner: countersign refused")
    await db.query("UPDATE workbench_users SET role='OWNER' WHERE id='USR-owner1'")
    assert.equal((await gov(OWNER_CHANGE_COUNTERSIGN_SQL,
      [a.reqId, id("AUD"), "USR-owner2", id("AUD")])).countersigned, true)
    await db.query("UPDATE workbench_users SET must_change_password=TRUE WHERE id='USR-owner2'")
    assert.equal((await gov(OWNER_DEMOTION_SQL,
      ["USR-owner1", "USR-owner2", a.reqId, id("AUD"), id("AUD")])).demoted, false,
      "countersigner in forced rotation: execute refused")
  } finally { await db.close() }
})

test("P2-2 promotion forces credential rotation before any owner authority", async () => {
  const { db, seed, gov, initiate, cool, user } = await govDb()
  try {
    await db.query("UPDATE workbench_users SET role='MANAGER' WHERE id='USR-owner2'")
    await seed("USR-mgr", "MANAGER")
    const p = await initiate("USR-owner1", "USR-mgr", "promote")
    await cool(p.reqId)
    assert.equal((await gov(OWNER_PROMOTION_SQL,
      ["USR-owner1", "USR-mgr", p.reqId, id("AUD"), id("AUD")])).promoted, true)
    const promoted = await user("USR-mgr")
    assert.equal(promoted.role, "OWNER")
    assert.equal(promoted.must_change_password, true,
      "pre-promotion password must not become a live OWNER credential")
    // Unrotated promoted owner cannot govern (actor gate), either
    // initiating a demotion or a promotion.
    assert.equal((await initiate("USR-mgr", "USR-owner1", "demote")).row.initiated, false)
    // After forced rotation (flag cleared by reset completion) the
    // promoted owner is exactly equal: demotion initiation works.
    await db.query("UPDATE workbench_users SET must_change_password=FALSE WHERE id='USR-mgr'")
    assert.equal((await initiate("USR-mgr", "USR-owner1", "demote")).row.initiated, true)
  } finally { await db.close() }
})

test("P2-3 step-up password bound: >72 bytes refused, multibyte counted in bytes", () => {
  assert.equal(stepUpPasswordAcceptable("x".repeat(72)), true)
  assert.equal(stepUpPasswordAcceptable("x".repeat(73)), false)
  assert.equal(stepUpPasswordAcceptable("é".repeat(36)), true) // 72 bytes
  assert.equal(stepUpPasswordAcceptable("é".repeat(37)), false) // 74 bytes
  assert.equal(stepUpPasswordAcceptable(""), false)
  assert.equal(stepUpPasswordAcceptable(undefined), false)
  assert.equal(stepUpPasswordAcceptable(123456789012), false)
  const server = read("lib/auth-server.ts")
  // Per-actor (not IP-only) attempt bound + failure log + context.
  assert.match(server, /stepup:\$\{actor\.id\}/)
  assert.match(server, /stepUpPasswordAcceptable/)
  assert.match(server, /workbench-stepup-failed/)
})

test("P2-4 create-owner is first-owner-only, policy-checked, forced rotation", async () => {
  assert.ok(validateBootstrapPassword("short"))
  assert.ok(validateBootstrapPassword("x".repeat(73)))
  assert.equal(validateBootstrapPassword("correct horse battery"), null)
  const script = read("scripts/create-owner.mjs")
  assert.match(script, /BOOTSTRAP_FIRST_OWNER_INSERT_SQL/)
  assert.match(script, /validateBootstrapPassword/)
  assert.doesNotMatch(script, /passwordHash, false/)
  const { db, user } = await govDb()
  try {
    // An Active OWNER already exists: first-owner insert refuses.
    const refused = await db.transaction(async (tx: any) => {
      await tx.query(OWNER_GOVERNANCE_LOCK_SQL)
      return tx.query(BOOTSTRAP_FIRST_OWNER_INSERT_SQL,
        ["USR-new", "New", "new@example.test", "hash", true])
    })
    assert.equal(refused.rows.length, 0)
    await db.query("UPDATE workbench_users SET role='MANAGER'")
    const created = await db.transaction(async (tx: any) => {
      await tx.query(OWNER_GOVERNANCE_LOCK_SQL)
      return tx.query(BOOTSTRAP_FIRST_OWNER_INSERT_SQL,
        ["USR-new", "New", "new@example.test", "hash", true])
    })
    assert.equal(created.rows.length, 1)
    assert.equal((await user("USR-new")).must_change_password, true)
  } finally { await db.close() }
})

test("P2-5 outbox claim: only stale pending/failed under attempt cap, leased once", async () => {
  const { db } = await govDb()
  try {
    const seedRow = (rid: string, status: string, attempts: number, ageMin: number) =>
      db.query(
        `INSERT INTO workbench_notification_outbox
         (id,kind,recipient,subject,body,status,attempts,created_at,updated_at)
         VALUES ($1,'owner-change','o@example.test','s','b',$2,$3,
                 NOW()-make_interval(mins=>$4),NOW()-make_interval(mins=>$4))`,
        [rid, status, attempts, ageMin])
    await seedRow("OB-stale-failed", "failed", 1, 30)
    await seedRow("OB-stale-pending", "pending", 0, 30)
    await seedRow("OB-fresh", "failed", 1, 0)
    await seedRow("OB-sent", "sent", 1, 30)
    await seedRow("OB-capped", "failed", 5, 30)
    const claimed = await db.query(NOTIFICATION_OUTBOX_CLAIM_SQL, [10])
    assert.deepEqual(claimed.rows.map((r: any) => r.id).sort(),
      ["OB-stale-failed", "OB-stale-pending"])
    assert.ok(claimed.rows.every((r: any) => r.attempts >= 1))
    // Lease: an immediate second claim gets nothing (updated_at fresh).
    assert.equal((await db.query(NOTIFICATION_OUTBOX_CLAIM_SQL, [10])).rows.length, 0)
    const server = read("lib/auth-server.ts")
    assert.match(server, /export async function retryNotificationOutbox/)
    // Post-commit notify failure must not throw/misreport: the
    // notify helpers catch per-recipient failures.
    assert.match(server, /workbench-notify-failed/)
    // Countersign/reject mail names target + request and reaches target.
    assert.match(server, /countersigned a pending owner demotion of/)
    assert.match(server, /request \$\{requestId\}/)
  } finally { await db.close() }
})

test("P3 legacy approve page carries no token and posts nothing", () => {
  const page = read("app/approve/page.tsx")
  assert.doesNotMatch(page, /useSearchParams|searchParams\.get|fetch\(|api\/auth\/approve/)
  assert.match(page, /\/pending/)
})
