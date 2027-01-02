import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
// @ts-expect-error plain-JS helper shared with the operator scripts
import { OWNER_CAP, OWNER_GOVERNANCE_LOCK_SQL, buildBootstrapOwnersInsertSql, decideBootstrapSeed } from "../scripts/owner-provisioning.mjs"

/**
 * gritgrid-workbench #79 successor: seed-owners governance bypass
 * (GPT 8288736148 / formal 6585472012, Astra formal 6585476541).
 * Bootstrap authority expires once initial provisioning or any
 * governance history exists: seed-owners may only create the
 * initial owner pair atomically from a zero-owner, zero-history
 * state; every later owner (second, replacement, re-promotion)
 * must go through the Option C governance flow (initiate -> 24h
 * cooling-off -> execute, durable audit, notify owners; demotion
 * additionally countersigned). Exact production SQL vs PGlite,
 * second statement after the governance advisory lock, mirroring
 * the operator scripts. Direction-swapped owner1<->owner2 cases.
 */
const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")

async function freshDb() {
  const { PGlite } = await import("@electric-sql/pglite")
  const db = new PGlite()
  for (const m of ["0001_auth_schema", "0002_password_reset_purpose",
    "0003_signup_email_verification", "0004_owner_promotion_audit",
    "0005_decision_audit_outbox", "0006_outbox_stepup_audit", "0007_outbox_event_identity", "0008_event_identity_check", "0009_reset_issuance_order"])
    await db.exec(read(`db/migrations/${m}.sql`))
  const seedBatch = (owners: [string, string][]) =>
    db.transaction(async (tx: any) => {
      await tx.query(OWNER_GOVERNANCE_LOCK_SQL)
      const params = owners.flatMap(([id, email]) => [id, id, email, "hash"])
      return (await tx.query(buildBootstrapOwnersInsertSql(owners.length), params)).rows
    })
  const insertUser = (id: string, role: string, status = "Active") => db.query(
    "INSERT INTO workbench_users (id,name,email,password_hash,role,status,must_change_password) VALUES ($1,$2,$3,'x',$4,$5,FALSE)",
    [id, id, `${id.toLowerCase()}@example.test`, role, status])
  const insertRequest = (id: string, kind: string, initiator: string,
    target: string, status: string, expired = false) => db.query(
    `INSERT INTO workbench_owner_change_requests
       (id,kind,initiator_id,target_id,status,not_before,expires_at)
     VALUES ($1,$2,$3,$4,$5,
             NOW() + make_interval(days => $6::int),
             NOW() + make_interval(days => $7::int))`,
    [id, kind, initiator, target, status,
     expired ? -2 : -1, expired ? -1 : 6])
  const insertAudit = (id: string, actor: string, target: string, action: string) =>
    db.query(
      `INSERT INTO workbench_owner_audit
         (id,request_id,actor_id,target_id,action,from_role,to_role,from_status,to_status)
       VALUES ($1,NULL,$2,$3,$4,'OWNER','MANAGER','Active','Active')`,
      [id, actor, target, action])
  const owners = async () => (await db.query(
    "SELECT id,email,must_change_password FROM workbench_users WHERE role='OWNER' ORDER BY id")).rows as any[]
  return { db, seedBatch, insertUser, insertRequest, insertAudit, owners }
}

test("initial pair seeds atomically from zero-owner zero-history state, then authority expires", async () => {
  const { db, seedBatch, owners } = await freshDb()
  try {
    assert.equal(OWNER_CAP, 2)
    const created = await seedBatch([
      ["USR-owner1", "owner1@example.test"],
      ["USR-owner2", "owner2@example.test"],
    ])
    assert.equal(created.length, 2, "both owners in one statement/transaction")
    assert.ok((await owners()).every((o) => o.must_change_password === true))
    // Rerun / replacement: bootstrap has expired.
    assert.equal((await seedBatch([
      ["USR-owner3", "owner3@example.test"],
      ["USR-owner4", "owner4@example.test"],
    ])).length, 0)
    assert.equal((await owners()).length, 2)
  } finally { await db.close() }
})

test("seed cannot mint owners once one owner exists (direction-swapped)", async () => {
  for (const [first, second] of [["owner1", "owner2"], ["owner2", "owner1"]]) {
    const { db, seedBatch, insertUser, owners } = await freshDb()
    try {
      // Legacy/pre-existing single owner (either identity): any
      // further seed mint is refused; the other owner must come
      // via governance promotion, not seed.
      await insertUser(`USR-${first}`, "OWNER")
      assert.equal(
        (await seedBatch([
          [`USR-${second}`, `${second}@example.test`],
          ["USR-owner3", "owner3@example.test"],
        ])).length, 0,
        `${first} exists -> seed refused`)
      assert.deepEqual((await owners()).map((o) => o.id), [`USR-${first}`])
    } finally { await db.close() }
  }
})

test("single-email seed refuses without consuming bootstrap, then pair succeeds (direction-swapped, #81 P2)", async () => {
  // GPT 8289476548: one clean email must not create a sole OWNER
  // and permanently expire bootstrap. Either identity alone
  // refuses at decision and SQL-builder level, creates nothing,
  // writes no governance history, and the clean pair then seeds.
  for (const [sole, other] of [["owner1", "owner2"], ["owner2", "owner1"]]) {
    const { db, seedBatch, owners } = await freshDb()
    try {
      const decision = decideBootstrapSeed([`${sole}@example.test`], [])
      assert.equal(decision.action, "refuse", `${sole} alone refused`)
      assert.equal(decision.reason, "pair-required")
      assert.deepEqual(decision.createEmails, [])
      assert.throws(() => buildBootstrapOwnersInsertSql(1),
        /exactly the initial owner pair/)
      assert.equal((await owners()).length, 0, "nothing created")
      const history = await db.query(
        `SELECT (SELECT COUNT(*) FROM workbench_owner_change_requests)
              + (SELECT COUNT(*) FROM workbench_owner_audit) AS n`)
      assert.equal(Number((history.rows[0] as any).n), 0,
        "bootstrap not consumed: no governance history")
      assert.equal((await seedBatch([
        [`USR-${sole}`, `${sole}@example.test`],
        [`USR-${other}`, `${other}@example.test`],
      ])).length, 2, "clean equal-owner pair then succeeds")
      assert.equal((await owners()).length, 2)
    } finally { await db.close() }
  }
})

test("seed cannot mint a replacement after demotion/governance history (direction-swapped)", async () => {
  for (const [remaining, demoted] of [["owner1", "owner2"], ["owner2", "owner1"]]) {
    const { db, seedBatch, insertUser, insertRequest, insertAudit, owners } =
      await freshDb()
    try {
      await insertUser(`USR-${remaining}`, "OWNER")
      await insertUser(`USR-${demoted}`, "MANAGER") // post-demotion role
      await insertRequest("REQ-1", "demote", `USR-${remaining}`,
        `USR-${demoted}`, "executed")
      await insertAudit("AUD-1", `USR-${remaining}`, `USR-${demoted}`,
        "demote-executed")
      assert.equal((await seedBatch([
        ["USR-replacement", "replacement@example.test"],
        ["USR-replacement2", "replacement2@example.test"],
      ])).length, 0,
        `${demoted} demoted -> seed replacement refused`)
      assert.deepEqual((await owners()).map((o) => o.id), [`USR-${remaining}`])
    } finally { await db.close() }
  }
})

test("any governance history alone expires bootstrap, even with zero owners", async () => {
  for (const history of ["request", "audit"] as const) {
    const { db, seedBatch, insertRequest, insertAudit, owners } =
      await freshDb()
    try {
      if (history === "request")
        await insertRequest("REQ-1", "promote", "USR-gone", "USR-target", "rejected")
      else
        await insertAudit("AUD-1", "USR-gone", "USR-target", "request-rejected")
      assert.equal((await seedBatch([
        ["USR-owner1", "owner1@example.test"],
        ["USR-owner2", "owner2@example.test"],
      ])).length, 0, `${history} history -> seed pair refused`)
      assert.equal((await owners()).length, 0)
    } finally { await db.close() }
  }
})

test("cap-2 counts pending/in-flight promotion reservations (direction-swapped)", async () => {
  for (const sole of ["owner1", "owner2"]) {
    for (const [status, expired] of [
      ["pending", false], ["countersigned", false], ["pending", true],
    ] as const) {
      const { db, seedBatch, insertUser, insertRequest, owners } = await freshDb()
      try {
        await insertUser(`USR-${sole}`, "OWNER")
        await insertUser("USR-candidate", "MANAGER")
        await insertRequest("REQ-1", "promote", `USR-${sole}`,
          "USR-candidate", status, expired)
        assert.equal((await seedBatch([
          ["USR-seeded", "seeded@example.test"],
          ["USR-seeded2", "seeded2@example.test"],
        ])).length, 0,
          `${sole} + ${status}${expired ? " (expired)" : ""} promote reservation -> seed refused`)
        assert.deepEqual((await owners()).map((o) => o.id), [`USR-${sole}`])
      } finally { await db.close() }
    }
  }
  // Reservation arithmetic in the guard itself: a live promote
  // reservation plus a 2-owner batch would exceed cap-2 even from
  // zero active owners (history guard also refuses; both pinned).
  const { db, seedBatch, insertRequest, owners } = await freshDb()
  try {
    await insertRequest("REQ-1", "promote", "USR-gone", "USR-candidate", "pending")
    assert.equal((await seedBatch([
      ["USR-owner1", "owner1@example.test"],
      ["USR-owner2", "owner2@example.test"],
    ])).length, 0)
    assert.equal((await owners()).length, 0)
    assert.match(buildBootstrapOwnersInsertSql(2),
      /kind = 'promote' AND status IN \('pending', 'countersigned'\)/)
  } finally { await db.close() }
})

test("disabled owner row is provisioning history: no seed replacement (direction-swapped)", async () => {
  for (const disabled of ["owner1", "owner2"]) {
    const { db, seedBatch, owners } = await freshDb()
    try {
      assert.equal((await seedBatch([
        ["USR-owner1", "owner1@example.test"],
        ["USR-owner2", "owner2@example.test"],
      ])).length, 2)
      await db.query("UPDATE workbench_users SET status='Disabled' WHERE id=$1",
        [`USR-${disabled}`])
      assert.equal((await seedBatch([
        ["USR-replacement", "replacement@example.test"],
        ["USR-replacement2", "replacement2@example.test"],
      ])).length, 0,
        `${disabled} disabled -> seed replacement refused`)
      assert.equal((await owners()).length, 2)
    } finally { await db.close() }
  }
})

test("batch is all-or-nothing and a refused attempt does not consume bootstrap", async () => {
  const { db, seedBatch, insertUser, owners } = await freshDb()
  try {
    await insertUser("USR-employee", "EMPLOYEE")
    // One batch email already exists (non-owner): the unique-email
    // conflict aborts the whole statement/transaction; neither
    // owner is created and the existing account is untouched.
    await assert.rejects(seedBatch([
      ["USR-owner1", "owner1@example.test"],
      ["USR-owner2", "usr-employee@example.test"],
    ]))
    assert.equal((await owners()).length, 0)
    const employee = (await db.query(
      "SELECT role,status FROM workbench_users WHERE id='USR-employee'")).rows[0] as any
    assert.deepEqual([employee.role, employee.status], ["EMPLOYEE", "Active"])
    // Bootstrap still available for a clean initial pair.
    assert.equal((await seedBatch([
      ["USR-owner1", "owner1@example.test"],
      ["USR-owner2", "owner2@example.test"],
    ])).length, 2)
    assert.throws(() => buildBootstrapOwnersInsertSql(0))
    assert.throws(() => buildBootstrapOwnersInsertSql(1),
      /exactly the initial owner pair/)
    assert.throws(() => buildBootstrapOwnersInsertSql(3))
  } finally { await db.close() }
})

test("scripts use only the expiring bootstrap paths; no cap-only mint remains", () => {
  const seed = read("scripts/seed-owners.mjs")
  const provisioning = read("scripts/owner-provisioning.mjs")
  const create = read("scripts/create-owner.mjs")
  assert.doesNotMatch(seed + provisioning + create, /BOOTSTRAP_OWNER_INSERT_SQL/)
  assert.match(seed, /buildBootstrapOwnersInsertSql/)
  // #80 P2: original-request decision before any filtering/hashing,
  // and the pair insert carries no per-row conflict skip.
  assert.match(seed, /decideBootstrapSeed/)
  assert.doesNotMatch(seed, /planProvisioning/)
  assert.doesNotMatch(buildBootstrapOwnersInsertSql(2), /ON CONFLICT/)
  assert.match(seed, /OWNER_GOVERNANCE_LOCK_SQL/)
  assert.doesNotMatch(seed, /DO UPDATE/)
  // Temporary passwords print only after the insert is confirmed.
  assert.ok(seed.indexOf("inserted.length") <
    seed.indexOf("Temporary password (shown once"))
  // #81 P2: no sole-owner mint remains anywhere. create-owner is
  // retired fail-closed (no DB, no credential read, no insert),
  // and the provisioning helper exports no first-owner SQL.
  assert.doesNotMatch(provisioning, /BOOTSTRAP_FIRST_OWNER_INSERT_SQL/)
  assert.doesNotMatch(create, /BOOTSTRAP_FIRST_OWNER_INSERT_SQL|INSERT INTO workbench_users|neon\(|DATABASE_URL|OWNER_PASSWORD/)
  assert.match(create, /create-owner is retired/)
  assert.match(create, /seed-owners/)
  assert.match(seed, /emails\.length !== OWNER_CAP/)
  assert.match(provisioning, /workbench_owner_change_requests/)
  assert.match(provisioning, /workbench_owner_audit/)
})

test("seed decision refuses partial pairs before filtering (direction-swapped, #80 P2)", () => {
  // Existing non-owner + new owner, either order: refuse the whole
  // request; never filter down to a single-owner seed.
  for (const requested of [
    ["employee@example.test", "owner2@example.test"],
    ["owner1@example.test", "employee@example.test"],
  ]) {
    const d = decideBootstrapSeed(requested, ["Employee@Example.Test"])
    assert.equal(d.action, "refuse", requested.join(","))
    assert.equal(d.reason, "existing-plus-new")
    assert.deepEqual(d.createEmails, [])
  }
  // Three requested with one existing must not filter to a pair;
  // three all-new likewise exceeds the original-request cap.
  for (const [requested, existing] of [
    [["employee@example.test", "owner1@example.test", "owner2@example.test"],
     ["employee@example.test"]],
    [["owner1@example.test", "owner2@example.test", "owner3@example.test"], []],
  ] as const) {
    const d = decideBootstrapSeed([...requested], [...existing])
    assert.equal(d.action, "refuse")
    assert.equal(d.reason, "too-many-requested")
    assert.deepEqual(d.createEmails, [])
  }
  // Clean initial pair: create exactly what was requested.
  assert.deepEqual(
    decideBootstrapSeed(["owner1@example.test", "owner2@example.test"], []),
    { action: "create", reason: null,
      createEmails: ["owner1@example.test", "owner2@example.test"],
      existingEmails: [] })
  // Single clean email (either identity) and single existing
  // email refuse: mandatory pair, bootstrap not consumed (#81 P2).
  for (const sole of ["owner1@example.test", "owner2@example.test"]) {
    const single = decideBootstrapSeed([sole], [])
    assert.equal(single.action, "refuse", sole)
    assert.equal(single.reason, "pair-required")
    assert.deepEqual(single.createEmails, [])
    assert.equal(decideBootstrapSeed([sole], [sole]).reason, "pair-required")
  }
  // Rerun with every requested account already present: safe no-op,
  // nothing created, credentials untouched.
  const rerun = decideBootstrapSeed(
    ["owner1@example.test", "owner2@example.test"],
    ["owner2@example.test", "owner1@example.test"])
  assert.equal(rerun.action, "noop")
  assert.deepEqual(rerun.createEmails, [])
})

test("concurrent email claim aborts the whole initial pair (direction-swapped, #80 P2)", async () => {
  // Deterministic concurrent-signup simulation: a trigger claims
  // the second batch email (as a non-owner) the moment the first
  // owner row is inserted, i.e. after the guard snapshot. With
  // ON CONFLICT DO NOTHING the first owner committed alone
  // (partial bootstrap, stranded must-change account); the pair
  // insert must instead abort and roll back everything.
  for (const [first, second] of [["owner1", "owner2"], ["owner2", "owner1"]]) {
    const { db, seedBatch, owners } = await freshDb()
    try {
      await db.exec(`
        CREATE FUNCTION claim_second_email() RETURNS trigger AS $$
        BEGIN
          INSERT INTO workbench_users
            (id,name,email,password_hash,role,status,must_change_password)
          VALUES ('USR-claimant','Claimant','${second}@example.test',
                  'x','EMPLOYEE','Active',FALSE);
          RETURN NEW;
        END $$ LANGUAGE plpgsql;
        CREATE TRIGGER claim_second_email_trigger
          AFTER INSERT ON workbench_users
          FOR EACH ROW WHEN (NEW.email = '${first}@example.test')
          EXECUTE FUNCTION claim_second_email();`)
      await assert.rejects(seedBatch([
        [`USR-${first}`, `${first}@example.test`],
        [`USR-${second}`, `${second}@example.test`],
      ]), `${first} first, ${second} claimed concurrently -> abort`)
      assert.equal((await owners()).length, 0,
        "no partial single-owner bootstrap remains")
      const claimant = await db.query(
        "SELECT COUNT(*)::int AS n FROM workbench_users WHERE id='USR-claimant'")
      assert.equal((claimant.rows[0] as any).n, 0,
        "statement rollback leaves no residue")
      // A clean subsequent initial-pair seed remains possible.
      await db.exec("DROP TRIGGER claim_second_email_trigger ON workbench_users")
      assert.equal((await seedBatch([
        ["USR-owner1", "owner1@example.test"],
        ["USR-owner2", "owner2@example.test"],
      ])).length, 2)
    } finally { await db.close() }
  }
})
