// Node module-customisation hooks for the non-production E2E harness.
//
// They let the test import the REAL lib/auth-server.ts (and its real
// dependencies lib/auth-flow.ts, lib/auth-schema.ts, lib/email-core.ts)
// under plain Node type-stripping, substituting only the three seams
// that cannot exist outside the deployed app:
//   - "server-only"              -> no-op marker stub
//   - "next/headers"             -> in-process cookie jar stub
//   - "@neondatabase/serverless" -> disposable-Postgres (PGlite) stub
// Everything else — bcrypt, HMAC OTP hashing, approval-token signing,
// rate-limit SQL, email payload construction and the Resend HTTP call
// shape (captured by a mocked global fetch) — is production code.
//
// Extensionless relative imports ("./auth-flow") are resolved to the
// sibling .ts file, matching the bundler resolution Next.js uses.
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"

const stub = (name) => new URL(`./stubs/${name}`, import.meta.url).href

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: stub("server-only.mjs"), shortCircuit: true }
  if (specifier === "next/headers") return { url: stub("next-headers.mjs"), shortCircuit: true }
  if (specifier === "@neondatabase/serverless")
    return { url: stub("neon-serverless.mjs"), shortCircuit: true }
  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    !/\.[a-z]+$/.test(specifier) &&
    context.parentURL
  ) {
    const candidate = new URL(`${specifier}.ts`, context.parentURL)
    if (existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true }
  }
  return nextResolve(specifier, context)
}
