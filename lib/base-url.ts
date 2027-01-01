/**
 * Shared WORKBENCH_BASE_URL validation (Astra 8276089174).
 *
 * One validator for every consumer of the configured public origin:
 * the middleware session-verification trust check (lib/auth-gate.ts)
 * and emailed token links (lib/email-core.ts). Previously email
 * links used the raw env value with a silent canonical default, so a
 * userinfo/http/path/garbage value produced wrong-host or malformed
 * reset/approval links while middleware validated strictly.
 *
 * Fail closed, no default: a missing or invalid value returns null
 * and callers must not mint or send token links. The value must be
 * a bare origin — no userinfo, path, query, or fragment. Production
 * requires https on a dotted public hostname with no non-default
 * port; outside production http is allowed only on loopback (local
 * development), https anywhere dotted or loopback.
 */
export function parseWorkbenchBaseUrl(
  value: string | undefined,
  nodeEnv?: string,
): string | null {
  const raw = value?.trim()
  if (!raw) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.username || url.password) return null
  if (url.pathname !== "/" && url.pathname !== "") return null
  if (url.search || url.hash) return null
  const host = url.hostname.toLowerCase()
  const loopback =
    host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]"
  if (nodeEnv === "production") {
    if (url.protocol !== "https:") return null
    // DNS hostname only in production: reject every IP literal
    // (IPv4 private/link-local/loopback/CGNAT/reserved/documentation,
    // IPv6 incl. mapped forms) — a public origin is a named host.
    const ipv4Literal = /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
    const ipv6Literal = host.includes(":") || host.startsWith("[")
    const numericLabels = host.split(".").every((l) => /^\d+$/.test(l))
    if (loopback || ipv4Literal || ipv6Literal || numericLabels || !host.includes(".")) return null
    if (url.port && url.port !== "443") return null
  } else {
    if (url.protocol === "http:") {
      if (!loopback) return null
    } else if (url.protocol !== "https:") {
      return null
    } else if (!loopback && !host.includes(".")) {
      return null
    }
  }
  return url.origin
}
