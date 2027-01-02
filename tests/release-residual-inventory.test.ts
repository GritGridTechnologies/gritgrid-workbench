import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"

/**
 * WB111: release-residual inventory drift guard.
 *
 * GPT parallel-work order residual plan/test inventory. This test
 * pins docs/release-residual-inventory.md to the actual tree so the
 * inventory cannot silently drift from the migrations, retry-cron
 * wiring and open gates it describes. It proves inventory accuracy
 * only -- not migration application, two-connection PostgreSQL,
 * cron scheduling, authenticated E2E or G-Q2 ratification, all of
 * which the inventory must keep labelling unproven/open.
 */
const root = new URL("../", import.meta.url)
const read = (p: string) => readFileSync(new URL(p, root), "utf8")
const manifest = JSON.parse(read("db/auth-schema.json"))

test("WB111 inventory covers migrations 0004-0009 with rollback files", () => {
  const doc = read("docs/release-residual-inventory.md")
  const pending = manifest.migrations.filter(
    (m: { version: number }) => m.version >= 4 && m.version <= 9,
  )
  assert.deepEqual(
    pending.map((m: { version: number }) => m.version),
    [4, 5, 6, 7, 8, 9],
    "manifest must list contiguous versions 4-9",
  )
  for (const m of pending) {
    assert.ok(
      existsSync(new URL(`db/migrations/${m.name}.sql`, root)),
      `${m.name}.sql must exist`,
    )
    assert.ok(
      existsSync(new URL(`db/migrations/${m.name}.rollback.sql`, root)),
      `${m.name}.rollback.sql must exist`,
    )
    assert.ok(doc.includes(m.name), `inventory must name ${m.name}`)
  }
  for (const phrase of [
    "preflight",
    "rollback",
    "checksum",
    "backup",
    "owner-approved",
    "unapplied",
  ]) {
    assert.ok(
      doc.toLowerCase().includes(phrase),
      `inventory must cover ${phrase}`,
    )
  }
})

test("WB111 inventory labels two-connection PG, retry cron, E2E, G-Q2 truthfully", () => {
  const doc = read("docs/release-residual-inventory.md")
  // No production cron is wired in this tree; inventory must not
  // claim one while that stays true.
  const vercel = existsSync(new URL("vercel.json", root))
    ? read("vercel.json")
    : ""
  if (!vercel.includes('"crons"')) {
    assert.match(doc, /retry cron[^.]*manual/i)
  }
  for (const phrase of [
    "two-connection",
    "NOT VERIFIED",
    "login-first",
    "authenticated",
    "G-Q2",
    "target-veto",
    "HOLD",
  ]) {
    assert.ok(doc.includes(phrase), `inventory must state ${phrase}`)
  }
  assert.doesNotMatch(doc, /migration[s]? (?:are|is) applied in production/i)
  assert.doesNotMatch(doc, /authenticated E2E (?:is )?verified(?! NOT)/i)
})
