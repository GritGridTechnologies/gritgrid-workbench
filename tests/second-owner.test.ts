import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { register } from "node:module"
import test from "node:test"
import {
  OWNER_PROMOTION_SQL, OWNER_CHANGE_INITIATE_SQL, OWNER_GOVERNANCE_LOCK_SQL,
  SESSION_ISSUE_SQL, PASSWORD_RESET_COMPLETION_SQL,
  LOGIN_OTP_MINT_SQL, SIGNUP_OTP_MINT_SQL, FORGOT_RESET_MINT_SQL,
  FORCED_RESET_MINT_SQL, DECISION_APPLY_SQL, NOTIFICATION_OUTBOX_INSERT_SQL,
  NOTIFICATION_OUTBOX_MARK_SQL, NOTIFICATION_OUTBOX_CLAIM_SQL,
  NOTIFICATION_OUTBOX_FINALIZE_SQL,
  ownerPromotionDecision,
  ownerPromotionOutcome,
  type OwnerPromotionRow,
} from "../lib/auth-flow.ts"
import { CAPABILITIES, can } from "../lib/permissions.ts"
import { canDecideApproval } from "../lib/workbench-helpers.ts"
import { routeTestState } from "./stubs/route-test-state.ts"

/**
 * Second-owner promotion: pure decision matrix, the exact production
 * SQL executed against PGlite with the real migrations 0001-0003
 * (behavioural, not source-regex pins), and the real pending-approvals
 * route handler with the session layer stubbed (same loader pattern as
 * ai-proxy-route.test.ts).
 */

const OWNER = { id: "USR-owner1", role: "OWNER", status: "Active" }
const target = (over: Partial<{ id: string; role: string; status: string; mustChangePassword: boolean }> = {}) => ({
  id: "USR-target",
  role: "EMPLOYEE",
  status: "Pending",
  mustChangePassword: false,
  ...over,
})

test("promotion decision: active non-owner promotable; pending is active-account-first denied", () => {
  assert.deepEqual(ownerPromotionDecision(OWNER, target()), {
    kind: "denied", reason: "target-ineligible",
  })
  assert.equal(ownerPromotionDecision(OWNER, target({ status: "Active", role: "MANAGER" })).kind, "promote")
  assert.equal(ownerPromotionDecision(OWNER, target({ status: "Active" })).kind, "promote")
  assert.equal(ownerPromotionDecision(OWNER, target({ role: "OWNER", status: "Active" })).kind, "already-owner")
  assert.deepEqual(ownerPromotionDecision(OWNER, target({ status: "Active" }), 2), { kind: "denied", reason: "owner-cap-reached" })
})

test("promotion decision: already-owner is idempotent, ineligible states fail closed", () => {
  assert.deepEqual(
    ownerPromotionDecision(OWNER, target({ status: "Active", role: "OWNER" })),
    { kind: "already-owner" },
  )
  for (const status of ["Rejected", "Disabled", "Unverified", "Bogus"]) {
    assert.deepEqual(ownerPromotionDecision(OWNER, target({ status })), {
      kind: "denied", reason: "target-ineligible",
    }, status)
  }
  assert.deepEqual(ownerPromotionDecision(OWNER, target({ role: "SUPERUSER", status: "Active" })), {
    kind: "denied", reason: "target-ineligible",
  })
  assert.deepEqual(ownerPromotionDecision(OWNER, null), { kind: "denied", reason: "target-not-found" })
  assert.deepEqual(
    ownerPromotionDecision(OWNER, target({ status: "Active", role: "MANAGER", mustChangePassword: true })),
    { kind: "denied", reason: "target-must-change-password" },
  )
})

test("promotion decision: non-owner or non-active actor is always denied", () => {
  for (const actor of [
    { id: "USR-m", role: "MANAGER", status: "Active" },
    { id: "USR-e", role: "EMPLOYEE", status: "Active" },
    { id: "USR-p", role: "OWNER", status: "Pending" },
    { id: "USR-d", role: "OWNER", status: "Disabled" },
  ]) {
    assert.deepEqual(ownerPromotionDecision(actor, target()), {
      kind: "denied", reason: "actor-not-owner",
    }, `${actor.role}/${actor.status}`)
  }
})

test("second owner equals first owner in every capability gate", () => {
  // Role is per-row and every gate keys off the role value alone, so a
  // promoted OWNER is indistinguishable from the first OWNER.
  for (const capability of Object.keys(CAPABILITIES) as Array<keyof typeof CAPABILITIES>) {
    assert.equal(can("OWNER", capability), true, capability)
  }
  assert.equal(canDecideApproval("OWNER"), true)
  assert.equal(canDecideApproval("MANAGER"), false)
  assert.equal(canDecideApproval("EMPLOYEE"), false)
  assert.equal(canDecideApproval(null), false)
})

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")

async function promotionDb() {
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  await db.exec(read("db/migrations/0001_auth_schema.sql"))
  await db.exec(read("db/migrations/0002_password_reset_purpose.sql"))
  await db.exec(read("db/migrations/0003_signup_email_verification.sql"))
  await db.exec(read("db/migrations/0004_owner_promotion_audit.sql"))
  await db.exec(read("db/migrations/0005_decision_audit_outbox.sql"))
  await db.exec(read("db/migrations/0006_outbox_stepup_audit.sql"))
  await db.exec(read("db/migrations/0007_outbox_event_identity.sql"))
  await db.exec(read("db/migrations/0008_event_identity_check.sql"))
  const seed = async (id: string, role: string, status: string, mustChange = false) => {
    await db.query(
      "INSERT INTO workbench_users (id, name, email, password_hash, role, status, must_change_password) VALUES ($1,$2,$3,'x',$4,$5,$6)",
      [id, id, `${id.toLowerCase()}@example.test`, role, status, mustChange],
    )
  }
  await seed("USR-owner1", "OWNER", "Active")
  return { db, seed }
}

let reqSeq = 0
/** Two-phase Option C promotion: initiate, backdate cooling-off in
 *  the disposable DB (time travel is test-only), execute. A denied
 *  initiation synthesises the execute-row shape with promoted=false. */
async function promote(db: any, actorId: string, targetId: string): Promise<OwnerPromotionRow> {
  reqSeq += 1
  const reqId = `REQ-${reqSeq}`
  // Mirror runOwnerGovernance(): advisory lock as a separate first
  // transaction statement, governance statement second, so its
  // counts snapshot is taken after the lock wait (GPT P1, PR #74).
  const gov = (text: string, params: unknown[]) =>
    db.transaction(async (tx: any) => {
      await tx.query(OWNER_GOVERNANCE_LOCK_SQL)
      return tx.query(text, params)
    })
  const init = (await gov(OWNER_CHANGE_INITIATE_SQL,
    [reqId, `AUD-i${reqSeq}`, actorId, targetId, "promote", `AUD-id${reqSeq}`])).rows[0] as any
  if (!init.initiated) {
    return { ...init, promoted: false, revoked_sessions: 0,
      invalidated_approval_tokens: 0, consumed_otps: 0, invalidated_resets: 0 }
  }
  await db.query("UPDATE workbench_owner_change_requests SET not_before = NOW() - interval '1 minute' WHERE id = $1", [reqId])
  const result = await gov(OWNER_PROMOTION_SQL, [actorId, targetId, reqId, `AUD-e${reqSeq}`, `AUD-ed${reqSeq}`])
  return result.rows[0] as OwnerPromotionRow
}

async function userState(db: any, id: string) {
  const result = await db.query("SELECT role, status, must_change_password FROM workbench_users WHERE id = $1", [id])
  return result.rows[0] as { role: string; status: string; must_change_password: boolean }
}

test("SQL: pending denied (active-first); approved Active account becomes OWNER, stale artefacts revoked; cap blocks third", async () => {
  const { db, seed } = await promotionDb()
  try {
    await seed("USR-pending", "EMPLOYEE", "Pending")
    // Pre-activation artefacts that must not survive promotion.
    await db.query("INSERT INTO workbench_sessions (id, user_id, token_hash, expires_at) VALUES ('S1','USR-pending','h1', NOW() + interval '1 hour')")
    await db.query("INSERT INTO workbench_approval_tokens (nonce, user_id, action, expires_at) VALUES ('N1','USR-pending','approve', NOW() + interval '1 day')")
    await db.query("INSERT INTO workbench_login_otps (id, user_id, challenge_hash, code_hash, purpose, expires_at) VALUES ('O1','USR-pending','ch1','code1','LOGIN', NOW() + interval '10 minutes')")
    await db.query("INSERT INTO workbench_password_resets (id, user_id, token_hash, purpose, expires_at) VALUES ('R1','USR-pending','rh1','FORGOT_PASSWORD', NOW() + interval '15 minutes')")

    const denied = await promote(db, "USR-owner1", "USR-pending")
    assert.equal(denied.promoted, false)
    await db.query("UPDATE workbench_users SET status = 'Active' WHERE id = 'USR-pending'")
    const row = await promote(db, "USR-owner1", "USR-pending")
    assert.equal(row.promoted, true)
    assert.equal(ownerPromotionOutcome("USR-owner1", row).kind, "promote")
    // #78 P2-2: forced credential rotation on promotion.
    assert.deepEqual(await userState(db, "USR-pending"), {
      role: "OWNER", status: "Active", must_change_password: true,
    })
    assert.equal(row.revoked_sessions, 1)
    assert.equal(row.invalidated_approval_tokens, 1)
    assert.equal(row.consumed_otps, 1)
    assert.equal(row.invalidated_resets, 1)
    const sessions = await db.query("SELECT COUNT(*)::int AS n FROM workbench_sessions WHERE user_id = 'USR-pending'")
    assert.equal((sessions.rows[0] as any).n, 0)
    // Two owners coexist: no constraint blocks a second OWNER row.
    const owners = await db.query("SELECT COUNT(*)::int AS n FROM workbench_users WHERE role = 'OWNER' AND status = 'Active'")
    assert.equal((owners.rows[0] as any).n, 2)
    // Cap 2: the promoted (equal) owner cannot chain-mint a third
    // (after completing forced rotation, so cap is the refusal).
    await db.query("UPDATE workbench_users SET must_change_password=FALSE WHERE id='USR-pending'")
    await seed("USR-third", "MANAGER", "Active")
    const bySecond = await promote(db, "USR-pending", "USR-third")
    assert.equal(bySecond.promoted, false)
    assert.deepEqual(ownerPromotionOutcome("USR-pending", bySecond),
      { kind: "denied", reason: "owner-cap-reached" })
    assert.equal((await userState(db, "USR-third")).role, "MANAGER")
  } finally {
    await db.close()
  }
})

test("SQL: active manager promoted, session revoked; repeat is idempotent and revokes nothing", async () => {
  const { db, seed } = await promotionDb()
  try {
    await seed("USR-manager", "MANAGER", "Active")
    await db.query("INSERT INTO workbench_sessions (id, user_id, token_hash, expires_at) VALUES ('S1','USR-manager','h1', NOW() + interval '1 hour')")
    const first = await promote(db, "USR-owner1", "USR-manager")
    assert.equal(first.promoted, true)
    assert.equal(first.revoked_sessions, 1)
    // New sign-in after promotion, then a retried promotion request.
    await db.query("INSERT INTO workbench_sessions (id, user_id, token_hash, expires_at) VALUES ('S2','USR-manager','h2', NOW() + interval '1 hour')")
    const retry = await promote(db, "USR-owner1", "USR-manager")
    assert.equal(retry.promoted, false)
    assert.deepEqual(ownerPromotionOutcome("USR-owner1", retry), { kind: "already-owner" })
    assert.equal(retry.revoked_sessions, 0)
    const sessions = await db.query("SELECT COUNT(*)::int AS n FROM workbench_sessions WHERE user_id = 'USR-manager'")
    assert.equal((sessions.rows[0] as any).n, 1)
    // Self-promotion by an owner is the same idempotent no-op.
    const self = await promote(db, "USR-owner1", "USR-owner1")
    assert.deepEqual(ownerPromotionOutcome("USR-owner1", self), { kind: "already-owner" })
  } finally {
    await db.close()
  }
})

test("SQL: non-owner, pending and missing actors cannot promote; target unchanged", async () => {
  const { db, seed } = await promotionDb()
  try {
    await seed("USR-manager", "MANAGER", "Active")
    await seed("USR-pending-owner", "OWNER", "Pending")
    await seed("USR-target", "EMPLOYEE", "Pending")
    for (const actorId of ["USR-manager", "USR-pending-owner", "USR-missing"]) {
      const row = await promote(db, actorId, "USR-target")
      assert.equal(row.actor_is_owner, false, actorId)
      assert.equal(row.promoted, false, actorId)
      assert.deepEqual(ownerPromotionOutcome(actorId, row), {
        kind: "denied", reason: "actor-not-owner",
      })
      assert.deepEqual(await userState(db, "USR-target"), {
        role: "EMPLOYEE", status: "Pending", must_change_password: false,
      })
    }
  } finally {
    await db.close()
  }
})

test("SQL: rejected/disabled/unverified/must-change/missing targets fail closed", async () => {
  const { db, seed } = await promotionDb()
  try {
    await seed("USR-rejected", "EMPLOYEE", "Rejected")
    await seed("USR-disabled", "MANAGER", "Disabled")
    await seed("USR-unverified", "EMPLOYEE", "Unverified")
    await seed("USR-temp", "MANAGER", "Active", true)
    for (const id of ["USR-rejected", "USR-disabled", "USR-unverified", "USR-temp", "USR-missing"]) {
      const row = await promote(db, "USR-owner1", id)
      assert.equal(row.promoted, false, id)
      assert.equal(ownerPromotionOutcome("USR-owner1", row).kind, "denied", id)
    }
    assert.equal((await userState(db, "USR-rejected")).status, "Rejected")
    assert.equal((await userState(db, "USR-disabled")).role, "MANAGER")
    assert.equal((await userState(db, "USR-unverified")).status, "Unverified")
    const temp = await userState(db, "USR-temp")
    assert.equal(temp.role, "MANAGER")
    assert.equal(temp.must_change_password, true)
  } finally {
    await db.close()
  }
})

// --- Route level: real handler, stubbed session layer -----------------

const here = new URL(".", import.meta.url)
const specifierMap: Record<string, string> = {
  "next/server": new URL("stubs/next-server.ts", here).href,
  "@/lib/auth-server": new URL("stubs/auth-server.ts", here).href,
  "@/lib/auth-flow": new URL("../lib/auth-flow.ts", here).href,
}
const loaderSource = `
let specifierMap = {}
export function initialize(data) { specifierMap = data.specifierMap }
export function resolve(specifier, context, nextResolve) {
  const url = specifierMap[specifier]
  if (url) return { url, shortCircuit: true }
  return nextResolve(specifier, context)
}
`
register(`data:text/javascript,${encodeURIComponent(loaderSource)}`, {
  parentURL: import.meta.url,
  data: { specifierMap },
} as Parameters<typeof register>[1])

const route = await import("../app/api/auth/pending/route.ts")

function post(body: unknown) {
  return new Request("https://workbench.example.test/api/auth/pending", {
    method: "POST",
    headers: { "Content-Type": "application/json", host: "workbench.example.test" },
    body: JSON.stringify(body),
  })
}

test("route: promote-owner requires an OWNER session; non-owners never reach promotion", async () => {
  const state = routeTestState()
  for (const [role, expected] of [[null, 401], ["EMPLOYEE", 403], ["MANAGER", 403]] as const) {
    state.sessionRole = role
    state.promotionCalls = []
    const response = await route.POST(post({ userId: "USR-pending", action: "promote-owner" }))
    assert.equal(response.status, expected, String(role))
    assert.deepEqual(state.promotionCalls, [])
  }
  state.sessionRole = "OWNER"
  state.promotionCalls = []
  const ok = await route.POST(post({ userId: "USR-pending", action: "promote-owner", stepUpPassword: "step-up-secret" }))
  assert.equal(ok.status, 200)
  assert.deepEqual(state.promotionCalls, [
    { actorId: "USR-test", actorRole: "OWNER", userId: "USR-pending", stepUp: true },
  ])
  const payload = await ok.json()
  assert.equal(payload.status, "pending")
  assert.equal(payload.kind, "promote")
})

test("route: body role/status claims are ignored; approve never promotes", async () => {
  const state = routeTestState()
  state.sessionRole = "OWNER"
  state.promotionCalls = []
  state.decideCalls = []
  const response = await route.POST(
    post({ userId: "USR-pending", action: "approve", role: "OWNER", status: "Active" }),
  )
  assert.equal(response.status, 200)
  assert.deepEqual(state.promotionCalls, [])
  assert.deepEqual(state.decideCalls, [{ actorId: "USR-test", userId: "USR-pending", action: "approve", stepUp: false }])
  const bogus = await route.POST(post({ userId: "USR-pending", action: "make-owner" }))
  assert.equal(bogus.status, 400)
  assert.deepEqual(state.promotionCalls, [])
})

test("route: queue listing is OWNER-only and includes owners/promotable", async () => {
  const state = routeTestState()
  state.sessionRole = "MANAGER"
  assert.equal((await route.GET(new Request("https://workbench.example.test/api/auth/pending"))).status, 403)
  state.sessionRole = null
  assert.equal((await route.GET(new Request("https://workbench.example.test/api/auth/pending"))).status, 401)
  state.sessionRole = "OWNER"
  const response = await route.GET(new Request("https://workbench.example.test/api/auth/pending"))
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.pending.length, 1)
  assert.equal(payload.promotable[0].role, "MANAGER")
  assert.equal(payload.owners.length, 1)
})

test("Q1: promotion-first aborts stale-role session issue and reset completion", async () => {
  const { db, seed } = await promotionDb()
  try {
    await seed("USR-race", "EMPLOYEE", "Active")
    const promoted = await promote(db, "USR-owner1", "USR-race")
    assert.equal(promoted.promoted, true)
    // In-flight OTP completion holding pre-promotion EMPLOYEE snapshot.
    const issued = await db.query(SESSION_ISSUE_SQL,
      ["S-race", "USR-race", "h-race", new Date(Date.now() + 3600_000), "EMPLOYEE"])
    assert.equal(issued.rows.length, 0)
    // In-flight reset holding pre-promotion snapshot cannot rotate password.
    const reset = await db.query(PASSWORD_RESET_COMPLETION_SQL,
      ["new-hash", "USR-race", false, "EMPLOYEE", "R-race", "FORGOT_PASSWORD"])
    assert.equal(reset.rows.length, 0)
    const row = await db.query("SELECT password_hash FROM workbench_users WHERE id='USR-race'")
    assert.equal((row.rows[0] as any).password_hash, "x")
    // #78 P2-2: even a current OWNER snapshot gets no session
    // until forced rotation completes.
    const unrotated = await db.query(SESSION_ISSUE_SQL,
      ["S-unrotated", "USR-race", "h-u", new Date(Date.now() + 3600_000), "OWNER"])
    assert.equal(unrotated.rows.length, 0)
    await db.query("UPDATE workbench_users SET must_change_password=FALSE WHERE id='USR-race'")
    // Control: current OWNER snapshot completes after rotation.
    const ok = await db.query(SESSION_ISSUE_SQL,
      ["S-ok", "USR-race", "h-ok", new Date(Date.now() + 3600_000), "OWNER"])
    assert.equal(ok.rows.length, 1)
  } finally { await db.close() }
})

// --- Q1c-Q1f promotion-race residuals + stub P3 branch tests --------
// Behavioural, exact production SQL against PGlite: promotion-first
// stale snapshots must mint/invalidate/delete nothing, fresh
// post-promotion artefacts must survive, and current-snapshot
// controls must still succeed.

const future = () => new Date(Date.now() + 3600_000)

test("Q1c/Q1e: stale login-OTP mint after promotion mints nothing, fresh OTP preserved", async () => {
  const { db, seed } = await promotionDb()
  try {
    await seed("USR-a", "EMPLOYEE", "Active")
    await promote(db, "USR-owner1", "USR-a")
    const fresh = await db.query(LOGIN_OTP_MINT_SQL,
      ["O-fresh", "USR-a", "ch-f", "code-f", future(), "OWNER", "x"])
    assert.equal(fresh.rows.length, 1)
    const stale = await db.query(LOGIN_OTP_MINT_SQL,
      ["O-stale", "USR-a", "ch-s", "code-s", future(), "EMPLOYEE", "x"])
    assert.equal(stale.rows.length, 0)
    const rows = await db.query(
      "SELECT id, consumed_at FROM workbench_login_otps WHERE user_id = 'USR-a'")
    assert.deepEqual(rows.rows.map((r: any) => [r.id, r.consumed_at]), [["O-fresh", null]])
  } finally { await db.close() }
})

test("Q1c/Q1e: stale forgot-reset mint after promotion mints nothing, fresh reset preserved", async () => {
  const { db, seed } = await promotionDb()
  try {
    await seed("USR-b", "EMPLOYEE", "Active")
    await promote(db, "USR-owner1", "USR-b")
    await db.query("UPDATE workbench_users SET must_change_password=FALSE WHERE id='USR-b'") // rotation done
    assert.equal((await db.query(FORGOT_RESET_MINT_SQL,
      ["R-fresh", "USR-b", "rh-f", future(), "OWNER", "x"])).rows.length, 1)
    assert.equal((await db.query(FORGOT_RESET_MINT_SQL,
      ["R-stale", "USR-b", "rh-s", future(), "EMPLOYEE", "x"])).rows.length, 0)
    const rows = await db.query(
      "SELECT id, used_at FROM workbench_password_resets WHERE user_id = 'USR-b'")
    assert.deepEqual(rows.rows.map((r: any) => [r.id, r.used_at]), [["R-fresh", null]])
  } finally { await db.close() }
})

test("Q1c: forced-reset mint requires snapshot role+must-change; signup mint requires Unverified", async () => {
  const { db, seed } = await promotionDb()
  try {
    await seed("USR-c", "EMPLOYEE", "Active", true)
    assert.equal((await db.query(FORCED_RESET_MINT_SQL,
      ["R1", "USR-c", "h1", future(), "EMPLOYEE"])).rows.length, 1)
    assert.equal((await db.query(FORCED_RESET_MINT_SQL,
      ["R2", "USR-c", "h2", future(), "OWNER"])).rows.length, 0)
    await seed("USR-d", "EMPLOYEE", "Pending")
    assert.equal((await db.query(SIGNUP_OTP_MINT_SQL,
      ["O1", "USR-d", "ch", "code", future()])).rows.length, 0)
    await seed("USR-e", "EMPLOYEE", "Unverified")
    assert.equal((await db.query(SIGNUP_OTP_MINT_SQL,
      ["O2", "USR-e", "ch", "code", future()])).rows.length, 1)
  } finally { await db.close() }
})

test("Q1d retired: no bearer pair mint; decision by either owner audits actor, legacy tokens invalidated", async () => {
  const { db, seed } = await promotionDb()
  try {
    await seed("USR-f", "EMPLOYEE", "Pending")
    await seed("USR-owner2", "OWNER", "Active")
    // Legacy bearer rows from before retirement: decision kills them.
    await db.query("INSERT INTO workbench_approval_tokens (nonce, user_id, action, expires_at) VALUES ('N-approve', 'USR-f', 'approve', NOW() + interval '1 day'), ('N-reject', 'USR-f', 'reject', NOW() + interval '1 day')")
    // Non-owner actor decides and audits nothing.
    await seed("USR-mgrx", "MANAGER", "Active")
    assert.equal((await db.query(DECISION_APPLY_SQL,
      ["USR-f", "Active", "USR-mgrx", "AUD-dec-x"])).rows.length, 0)
    assert.equal(((await db.query(
      "SELECT COUNT(*)::int AS n FROM workbench_owner_audit WHERE id = 'AUD-dec-x'")).rows[0] as any).n, 0)
    // Second owner decides identically to the first (parity).
    assert.equal((await db.query(DECISION_APPLY_SQL,
      ["USR-f", "Active", "USR-owner2", "AUD-dec-1"])).rows.length, 1)
    const audit = await db.query(
      "SELECT actor_id, target_id, action FROM workbench_owner_audit WHERE id = 'AUD-dec-1'")
    assert.deepEqual(audit.rows, [{ actor_id: "USR-owner2", target_id: "USR-f", action: "signup-approved" }])
    const rows = await db.query(
      "SELECT nonce, used_at IS NOT NULL AS used FROM workbench_approval_tokens WHERE user_id = 'USR-f' ORDER BY nonce")
    assert.deepEqual(rows.rows, [
      { nonce: "N-approve", used: true }, { nonce: "N-reject", used: true }])
    // Repeat decision by first owner: denied, audited as denial.
    assert.equal((await db.query(DECISION_APPLY_SQL,
      ["USR-f", "Rejected", "USR-owner1", "AUD-dec-2"])).rows.length, 0)
    assert.equal(((await db.query(
      "SELECT action FROM workbench_owner_audit WHERE id = 'AUD-dec-2'")).rows[0] as any).action,
      "signup-decision-denied")
  } finally { await db.close() }
})

test("Q1e: stale decision after promotion invalidates no fresh approval token", async () => {
  const { db, seed } = await promotionDb()
  try {
    await seed("USR-g", "EMPLOYEE", "Pending")
    await db.query(DECISION_APPLY_SQL, ["USR-g", "Active", "USR-owner1", "AUD-g1"])
    await promote(db, "USR-owner1", "USR-g")
    await db.query("INSERT INTO workbench_approval_tokens (nonce, user_id, action, expires_at) VALUES ('N-fresh', 'USR-g', 'approve', NOW() + interval '1 day')")
    assert.equal((await db.query(DECISION_APPLY_SQL, ["USR-g", "Active", "USR-owner1", "AUD-g2"])).rows.length, 0)
    const fresh = await db.query("SELECT used_at FROM workbench_approval_tokens WHERE nonce = 'N-fresh'")
    assert.equal((fresh.rows[0] as any).used_at, null)
    await seed("USR-h", "EMPLOYEE", "Pending")
    await db.query("INSERT INTO workbench_approval_tokens (nonce, user_id, action, expires_at) VALUES ('N-h', 'USR-h', 'reject', NOW() + interval '1 day')")
    assert.equal((await db.query(DECISION_APPLY_SQL, ["USR-h", "Active", "USR-owner1", "AUD-h1"])).rows.length, 1)
    const decided = await db.query("SELECT used_at FROM workbench_approval_tokens WHERE nonce = 'N-h'")
    assert.notEqual((decided.rows[0] as any).used_at, null)
  } finally { await db.close() }
})

test("Q1f: reset claim+completion are one statement; failed guard consumes nothing", async () => {
  const { db, seed } = await promotionDb()
  try {
    await seed("USR-i", "EMPLOYEE", "Active")
    await promote(db, "USR-owner1", "USR-i")
    await db.query("UPDATE workbench_users SET must_change_password=FALSE WHERE id='USR-i'") // rotation done
    await db.query("INSERT INTO workbench_sessions (id, user_id, token_hash, expires_at) VALUES ('S-fresh', 'USR-i', 'h', NOW() + interval '1 hour')")
    await db.query("INSERT INTO workbench_login_otps (id, user_id, challenge_hash, code_hash, purpose, expires_at) VALUES ('O-fresh', 'USR-i', 'ch', 'code', 'LOGIN', NOW() + interval '10 minutes')")
    await db.query("INSERT INTO workbench_password_resets (id, user_id, token_hash, purpose, expires_at) VALUES ('R-fresh', 'USR-i', 'rh', 'FORGOT_PASSWORD', NOW() + interval '15 minutes'), ('R-other', 'USR-i', 'rh2', 'FORCED_FIRST_LOGIN', NOW() + interval '15 minutes')")
    const usedAt = async () => ((await db.query(
      "SELECT used_at FROM workbench_password_resets WHERE id = 'R-fresh'")).rows[0] as any).used_at
    // Stale pre-promotion snapshot: completion fails AND the reset
    // token is not consumed by a separate claim (the Q1f split).
    assert.equal((await db.query(PASSWORD_RESET_COMPLETION_SQL,
      ["new-hash", "USR-i", false, "EMPLOYEE", "R-fresh", "FORGOT_PASSWORD"])).rows.length, 0)
    assert.equal(await usedAt(), null)
    // Wrong purpose: fails, consumes nothing, password unchanged.
    assert.equal((await db.query(PASSWORD_RESET_COMPLETION_SQL,
      ["new-hash", "USR-i", false, "OWNER", "R-fresh", "FORCED_FIRST_LOGIN"])).rows.length, 0)
    assert.equal(await usedAt(), null)
    assert.equal(((await db.query(
      "SELECT password_hash FROM workbench_users WHERE id = 'USR-i'")).rows[0] as any).password_hash, "x")
    assert.equal(((await db.query(
      "SELECT COUNT(*)::int AS n FROM workbench_sessions WHERE user_id = 'USR-i'")).rows[0] as any).n, 1)
    // Control: current snapshot + right purpose completes, consumes
    // the token and cleans up sessions/OTPs/resets atomically.
    assert.equal((await db.query(PASSWORD_RESET_COMPLETION_SQL,
      ["new-hash", "USR-i", false, "OWNER", "R-fresh", "FORGOT_PASSWORD"])).rows.length, 1)
    assert.notEqual(await usedAt(), null)
    assert.equal(((await db.query(
      "SELECT COUNT(*)::int AS n FROM workbench_sessions WHERE user_id = 'USR-i'")).rows[0] as any).n, 0)
    assert.notEqual(((await db.query(
      "SELECT consumed_at FROM workbench_login_otps WHERE id = 'O-fresh'")).rows[0] as any).consumed_at, null)
    // GPT P2 (#76): claimed row excluded from cleanup CTE; every
    // OTHER outstanding reset is still invalidated on success.
    assert.notEqual(((await db.query(
      "SELECT used_at FROM workbench_password_resets WHERE id = 'R-other'")).rows[0] as any).used_at, null)
    assert.match(PASSWORD_RESET_COMPLETION_SQL, /id <> \$5/)
    // Replay of the consumed token fails closed.
    assert.equal((await db.query(PASSWORD_RESET_COMPLETION_SQL,
      ["other-hash", "USR-i", false, "OWNER", "R-fresh", "FORGOT_PASSWORD"])).rows.length, 0)
  } finally { await db.close() }
})

test("execute promotion re-checks from_status Active after cooling-off", async () => {
  const { db, seed } = await promotionDb()
  try {
    await seed("USR-j", "MANAGER", "Active")
    const gov = (text: string, params: unknown[]) =>
      db.transaction(async (tx: any) => {
        await tx.query(OWNER_GOVERNANCE_LOCK_SQL)
        return tx.query(text, params)
      })
    const init = (await gov(OWNER_CHANGE_INITIATE_SQL,
      ["REQ-j", "AUD-ij", "USR-owner1", "USR-j", "promote", "AUD-ijd"])).rows[0] as any
    assert.equal(init.initiated, true)
    await db.query("UPDATE workbench_owner_change_requests SET not_before = NOW() - interval '1 minute' WHERE id = 'REQ-j'")
    // Target is disabled during cooling-off: execution must not
    // reactivate them as OWNER.
    await db.query("UPDATE workbench_users SET status = 'Disabled' WHERE id = 'USR-j'")
    const exec = (await gov(OWNER_PROMOTION_SQL,
      ["USR-owner1", "USR-j", "REQ-j", "AUD-ej", "AUD-ejd"])).rows[0] as any
    assert.equal(exec.promoted, false)
    const row = (await db.query(
      "SELECT role, status FROM workbench_users WHERE id = 'USR-j'")).rows[0] as any
    assert.deepEqual([row.role, row.status], ["MANAGER", "Disabled"])
    // Control: reactivated target executes under the same request.
    await db.query("UPDATE workbench_users SET status = 'Active' WHERE id = 'USR-j'")
    const ok = (await gov(OWNER_PROMOTION_SQL,
      ["USR-owner1", "USR-j", "REQ-j", "AUD-ej2", "AUD-ejd2"])).rows[0] as any
    assert.equal(ok.promoted, true)
  } finally { await db.close() }
})

test("Pending OWNER cannot be approved into Active owner; reject and employee approve still work", async () => {
  const { db, seed } = await promotionDb()
  try {
    await seed("USR-pend-owner", "OWNER", "Pending")
    assert.equal((await db.query(DECISION_APPLY_SQL,
      ["USR-pend-owner", "Active", "USR-owner1", "AUD-po1"])).rows.length, 0)
    assert.equal(((await db.query(
      "SELECT action FROM workbench_owner_audit WHERE id = 'AUD-po1'")).rows[0] as any).action,
      "signup-decision-denied")
    assert.equal(((await db.query(
      "SELECT status FROM workbench_users WHERE id = 'USR-pend-owner'")).rows[0] as any).status, "Pending")
    assert.equal((await db.query(DECISION_APPLY_SQL,
      ["USR-pend-owner", "Rejected", "USR-owner1", "AUD-po2"])).rows.length, 1)
    await seed("USR-pend-emp", "EMPLOYEE", "Pending")
    assert.equal((await db.query(DECISION_APPLY_SQL,
      ["USR-pend-emp", "Active", "USR-owner1", "AUD-pe1"])).rows.length, 1)
  } finally { await db.close() }
})

test("source pins: bearer retired, env mailbox gone, outbox, GET actorId", () => {
  const server = read("lib/auth-server.ts")
  assert.doesNotMatch(server, /APPROVAL_TOKEN_PAIR_MINT_SQL|signApprovalToken|ownerEmail/)
  assert.doesNotMatch(read("lib/email-core.ts"), /WORKBENCH_OWNER_EMAIL|ownerEmail/)
  assert.match(server, /Approval links are retired/)
  // WB110: outbox entrypoints moved to lib/outbox-entrypoints.ts.
  assert.match(read("lib/outbox-entrypoints.ts"),
    /NOTIFICATION_OUTBOX_INSERT_SQL/)
  assert.match(server, /createOutboxEntrypoints\(/)
  assert.doesNotMatch(server, /export async function createOwner/)
  assert.doesNotMatch(server,
    /UPDATE workbench_password_resets SET used_at = NOW\(\) WHERE id = \$\{row\.id\}/)
  const route = read("app/api/auth/pending/route.ts")
  assert.match(route, /actorId: session\.user\.id/)
  assert.match(route, /decidePendingUser\(session\.user, userId, action, stepUpPassword\)/)
})

test("outbox: insert pending, mark sent/failed, secret kinds rejected by schema", async () => {
  const { db } = await promotionDb()
  try {
    await db.query(NOTIFICATION_OUTBOX_INSERT_SQL,
      ["OB-1", "owner-change", "o@example.test", "s", "b", null])
    await db.query(NOTIFICATION_OUTBOX_MARK_SQL, ["OB-1", "failed", "provider-500"])
    let row = (await db.query(
      "SELECT status, attempts, last_reason, sent_at FROM workbench_notification_outbox WHERE id = 'OB-1'")).rows[0] as any
    assert.deepEqual([row.status, row.attempts, row.last_reason, row.sent_at],
      ["failed", 1, "provider-500", null])
    // A duplicate initial mark is fenced out; retry goes via
    // claim + fenced finalize (#82 successor).
    assert.equal((await db.query(NOTIFICATION_OUTBOX_MARK_SQL,
      ["OB-1", "sent", null])).rows.length, 0)
    await db.query(
      "UPDATE workbench_notification_outbox SET next_attempt_at=NOW()-interval '1 minute' WHERE id='OB-1'")
    const claimed = await db.query(NOTIFICATION_OUTBOX_CLAIM_SQL, [10, "claim-1"])
    assert.deepEqual(claimed.rows.map((r: any) => r.id), ["OB-1"])
    await db.query(NOTIFICATION_OUTBOX_FINALIZE_SQL, ["OB-1", "claim-1", "sent", null])
    row = (await db.query(
      "SELECT status, attempts, sent_at IS NOT NULL AS sent FROM workbench_notification_outbox WHERE id = 'OB-1'")).rows[0] as any
    assert.deepEqual([row.status, row.attempts, row.sent], ["sent", 2, true])
    await assert.rejects(db.query(NOTIFICATION_OUTBOX_INSERT_SQL,
      ["OB-2", "otp", "o@example.test", "s", "secret", null]))
  } finally { await db.close() }
})

test("stub P3: sql.query branch hardening (4th arg, sparse, extra props, element types)", async () => {
  const specifier = "./e2e/stubs/neon-serverless.mjs"
  const { neon } = await import(specifier) as any
  const calls: unknown[] = []
  ;(globalThis as any).__e2eDb = {
    query: async (text: string, values: unknown[]) => { calls.push([text, values]); return { rows: [{ ok: 1 }] } },
  }
  try {
    const sql = neon("postgres://unused")
    assert.deepEqual(await sql.query("SELECT $1", ["a"]), [{ ok: 1 }])
    await assert.rejects(() => sql.query("SELECT 1", [], undefined, "extra"), /E2E harness/)
    await assert.rejects(() => sql.query("SELECT $1", [], {}), /options/)
    await assert.rejects(() => sql.query(42, []), /requires/)
    await assert.rejects(() => sql.query("SELECT $1", "x"), /requires/)
    const sparse: unknown[] = []
    sparse.length = 2
    sparse[1] = "b"
    await assert.rejects(() => sql.query("SELECT $1, $2", sparse), /E2E harness/)
    const extra: any = ["a"]
    extra.foo = "bar"
    await assert.rejects(() => sql.query("SELECT $1", extra), /E2E harness/)
    await assert.rejects(() => sql.query("SELECT $1", [Symbol("s")]), /E2E harness/)
    await assert.rejects(() => sql.query("SELECT $1", [BigInt(10)]), /E2E harness/)
    await assert.rejects(() => sql.query("SELECT $1", [new Date(NaN)]), /E2E harness/)
    await assert.rejects(() => sql.query("SELECT $1", [undefined]), /E2E harness/)
    assert.equal(calls.length, 1)
  } finally { delete (globalThis as any).__e2eDb }
})

test("stub P3: tagged-template hardening (plain string, count mismatch, element types)", async () => {
  const specifier = "./e2e/stubs/neon-serverless.mjs"
  const { neon } = await import(specifier) as any
  const calls: unknown[] = []
  ;(globalThis as any).__e2eDb = {
    query: async (text: string, values: unknown[]) => { calls.push([text, values]); return { rows: [{ ok: 1 }] } },
  }
  try {
    const sql = neon("postgres://unused")
    assert.deepEqual(await sql`SELECT ${"a"}`, [{ ok: 1 }])
    assert.deepEqual(calls[0], ["SELECT $1", ["a"]])
    await assert.rejects(() => sql("SELECT 1"), /E2E harness/)
    await assert.rejects(() => sql(["SELECT ", " AND ", ""], "a"), /E2E harness/)
    const symbolParam: any = Symbol("s")
    const bigintParam: any = BigInt(10)
    await assert.rejects(() => sql`SELECT ${symbolParam}`, /E2E harness/)
    await assert.rejects(() => sql`SELECT ${bigintParam}`, /E2E harness/)
    await assert.rejects(() => sql`SELECT ${new Date(NaN)}`, /E2E harness/)
    assert.equal(calls.length, 1)
  } finally { delete (globalThis as any).__e2eDb }
})
