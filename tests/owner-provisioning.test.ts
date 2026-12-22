import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
// @ts-expect-error plain-JS helper shared with the seed script
import { generateTemporaryPassword, parseSeedEmails, planProvisioning } from "../scripts/owner-provisioning.mjs"

test("provisioning preserves existing accounts: reruns skip, never overwrite", () => {
  const requested = ["existing-owner@example.com", "new-a@example.com", "new-b@example.com"]
  // First run: existing owner present, two new owners created.
  assert.deepEqual(planProvisioning(requested, ["Existing-Owner@Example.com"]), [
    { email: "existing-owner@example.com", action: "skip-existing" },
    { email: "new-a@example.com", action: "create" },
    { email: "new-b@example.com", action: "create" },
  ])
  // Rerun after creation: everything exists, everything skipped untouched.
  assert.ok(planProvisioning(requested, requested).every((p: { action: string }) => p.action === "skip-existing"))
})

test("seed emails come from env parsing only; duplicates/invalid refused", () => {
  assert.deepEqual(parseSeedEmails(" A@Example.com , b@example.com ").emails, ["a@example.com", "b@example.com"])
  assert.ok(parseSeedEmails("a@example.com,a@example.com").error)
  assert.ok(parseSeedEmails("not-an-email").error)
  assert.ok(parseSeedEmails("").error)
})

test("temporary passwords are high-entropy and unique per account", () => {
  const passwords = new Set(Array.from({ length: 50 }, () => generateTemporaryPassword()))
  assert.equal(passwords.size, 50)
  for (const pw of passwords) assert.ok(pw.length >= 32) // 24 bytes base64url
  assert.throws(() => generateTemporaryPassword(Buffer.alloc(8)))
})

test("seed script is insert-only: no overwrite/promote/rotate path", () => {
  const seed = readFileSync(new URL("../scripts/seed-owners.mjs", import.meta.url), "utf8")
  assert.match(seed, /ON CONFLICT \(LOWER\(email\)\) DO NOTHING/)
  assert.doesNotMatch(seed, /DO UPDATE/)
  assert.doesNotMatch(seed, /OWNER_SEED_PASSWORD|ALLOW_PROMOTE/)
  assert.match(seed, /must_change_password/)
  assert.match(seed, /generateTemporaryPassword\(\)/)
})
