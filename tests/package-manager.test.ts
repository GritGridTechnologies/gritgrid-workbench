import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"

/**
 * Canonical package manager is npm (GPT 8276803082): CI runs
 * `npm ci` against package-lock.json. A stale pnpm-lock.yaml made
 * Vercel pick pnpm and fail install with ERR_PNPM_OUTDATED_LOCKFILE
 * while CI stayed green. This guard runs in the unit suite (hence
 * in CI) so a competing lockfile or lockfile/package.json drift
 * fails loudly instead of only breaking the Vercel install.
 */
const root = new URL("../", import.meta.url)

test("package manager: npm only, no competing lockfile/workspace", () => {
  assert.equal(existsSync(new URL("package-lock.json", root)), true)
  for (const competing of [
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "yarn.lock",
    "bun.lockb",
    "bun.lock",
  ]) {
    assert.equal(existsSync(new URL(competing, root)), false, competing)
  }
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"))
  assert.match(pkg.packageManager ?? "", /^npm@\d+\.\d+\.\d+$/)
})

test("package manager: package-lock.json in sync with package.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"))
  const lock = JSON.parse(readFileSync(new URL("package-lock.json", root), "utf8"))
  assert.equal(lock.name, pkg.name)
  assert.equal(lock.version, pkg.version)
  const lockRoot = lock.packages?.[""]
  assert.ok(lockRoot, "lockfile root package entry")
  assert.deepEqual(lockRoot.dependencies ?? {}, pkg.dependencies ?? {})
  assert.deepEqual(lockRoot.devDependencies ?? {}, pkg.devDependencies ?? {})
})
