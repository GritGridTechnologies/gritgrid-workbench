import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { register } from "node:module"
import test from "node:test"
import {
  OWNER_PROMOTION_SQL, SESSION_ISSUE_SQL, PASSWORD_RESET_COMPLETION_SQL,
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

test("promotion decision: pending and active non-owner are promotable", () => {
  assert.deepEqual(ownerPromotionDecision(OWNER, target()), {
    kind: "promote", fromRole: "EMPLOYEE", fromStatus: "Pending",
  })
  assert.equal(ownerPromotionDecision(OWNER, target({ status: "Active", role: "MANAGER" })).kind, "promote")
  assert.equal(ownerPromotionDecision(OWNER, target({ status: "Active" })).kind, "promote")
  assert.equal(ownerPromotionDecision(OWNER, target({ role: "OWNER" })).kind, "promote")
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
  const seed = async (id: string, role: string, status: string, mustChange = false) => {
    await db.query(
      "INSERT INTO workbench_users (id, name, email, password_hash, role, status, must_change_password) VALUES ($1,$2,$3,'x',$4,$5,$6)",
      [id, id, `${id.toLowerCase()}@example.test`, role, status, mustChange],
    )
  }
  await seed("USR-owner1", "OWNER", "Active")
  return { db, seed }
}

async function promote(db: any, actorId: string, targetId: string): Promise<OwnerPromotionRow> {
  const result = await db.query(OWNER_PROMOTION_SQL, [actorId, targetId])
  return result.rows[0] as OwnerPromotionRow
}

async function userState(db: any, id: string) {
  const result = await db.query("SELECT role, status, must_change_password FROM workbench_users WHERE id = $1", [id])
  return result.rows[0] as { role: string; status: string; must_change_password: boolean }
}

test("SQL: pending account becomes Active OWNER atomically, stale tokens/sessions revoked", async () => {
  const { db, seed } = await promotionDb()
  try {
    await seed("USR-pending", "EMPLOYEE", "Pending")
    // Pre-activation artefacts that must not survive promotion.
    await db.query("INSERT INTO workbench_sessions (id, user_id, token_hash, expires_at) VALUES ('S1','USR-pending','h1', NOW() + interval '1 hour')")
    await db.query("INSERT INTO workbench_approval_tokens (nonce, user_id, action, expires_at) VALUES ('N1','USR-pending','approve', NOW() + interval '1 day')")
    await db.query("INSERT INTO workbench_login_otps (id, user_id, challenge_hash, code_hash, purpose, expires_at) VALUES ('O1','USR-pending','ch1','code1','LOGIN', NOW() + interval '10 minutes')")
    await db.query("INSERT INTO workbench_password_resets (id, user_id, token_hash, purpose, expires_at) VALUES ('R1','USR-pending','rh1','FORGOT_PASSWORD', NOW() + interval '15 minutes')")

    const row = await promote(db, "USR-owner1", "USR-pending")
    assert.equal(row.promoted, true)
    assert.equal(ownerPromotionOutcome("USR-owner1", row).kind, "promote")
    assert.deepEqual(await userState(db, "USR-pending"), {
      role: "OWNER", status: "Active", must_change_password: false,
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
    // The second owner can promote a third: authority is the role, not identity.
    await seed("USR-third", "MANAGER", "Active")
    const bySecond = await promote(db, "USR-pending", "USR-third")
    assert.equal(bySecond.promoted, true)
    assert.equal((await userState(db, "USR-third")).role, "OWNER")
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
  const ok = await route.POST(post({ userId: "USR-pending", action: "promote-owner" }))
  assert.equal(ok.status, 200)
  assert.deepEqual(state.promotionCalls, [
    { actorId: "USR-test", actorRole: "OWNER", userId: "USR-pending" },
  ])
  const payload = await ok.json()
  assert.equal(payload.role, "OWNER")
  assert.equal(payload.promoted, true)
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
  assert.deepEqual(state.decideCalls, [{ userId: "USR-pending", action: "approve" }])
  const bogus = await route.POST(post({ userId: "USR-pending", action: "make-owner" }))
  assert.equal(bogus.status, 400)
  assert.deepEqual(state.promotionCalls, [])
})

test("route: queue listing is OWNER-only and includes owners/promotable", async () => {
  const state = routeTestState()
  state.sessionRole = "MANAGER"
  assert.equal((await route.GET()).status, 403)
  state.sessionRole = null
  assert.equal((await route.GET()).status, 401)
  state.sessionRole = "OWNER"
  const response = await route.GET()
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
      ["new-hash", "USR-race", false, "EMPLOYEE"])
    assert.equal(reset.rows.length, 0)
    const row = await db.query("SELECT password_hash FROM workbench_users WHERE id='USR-race'")
    assert.equal((row.rows[0] as any).password_hash, "x")
    // Control: current OWNER snapshot completes both.
    const ok = await db.query(SESSION_ISSUE_SQL,
      ["S-ok", "USR-race", "h-ok", new Date(Date.now() + 3600_000), "OWNER"])
    assert.equal(ok.rows.length, 1)
  } finally { await db.close() }
})
