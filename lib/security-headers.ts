/**
 * Security response headers for every Workbench route (issue #8 Phase 1).
 * Applied from next.config.ts `headers()`; pure data so unit tests can
 * assert the exact policy without booting Next.js.
 *
 * Content-Security-Policy exceptions, and why each is required:
 * - script-src 'unsafe-inline': Next.js App Router emits inline
 *   hydration/flight scripts; without a per-request nonce middleware
 *   (a larger auth-adjacent change, out of Phase 1 scope) inline
 *   scripts must be allowed or the app does not hydrate.
 * - script-src https://va.vercel-scripts.com: Vercel Analytics and
 *   Speed Insights (already dependencies in app/layout.tsx).
 * - style-src 'unsafe-inline': Tailwind/next-themes inline styles and
 *   React style attributes (e.g. progress/bar widths).
 * - img-src https: : artifact preview images are provider-reported
 *   backend URLs and this repo has no fixed artifact storage/CDN host
 *   to allowlist (see the documented constraint on safeArtifactUrl in
 *   lib/ceo-centre.ts, which enforces HTTPS-only, credential-free URLs
 *   from the authenticated backend; previews render no-referrer).
 *   Narrow this directive to the storage host(s) together with
 *   safeArtifactUrl once the backend publishes one. data:/blob: cover
 *   generated previews.
 * - connect-src https://vitals.vercel-insights.com: Speed Insights
 *   beacons. All Workbench API traffic is same-origin (/api/...), so no
 *   backend origin is exposed to the browser.
 * Everything else is locked to 'self' or 'none': no framing
 * (frame-ancestors 'none' + X-Frame-Options DENY), no plugins
 * (object-src 'none'), forms and base URI same-origin only.
 *
 * HSTS is set here so it does not depend on hosting-platform defaults;
 * it is ignored by browsers over plain HTTP (local development).
 */

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://va.vercel-scripts.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' https://vitals.vercel-insights.com",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "upgrade-insecure-requests",
].join("; ")

export interface SecurityHeader {
  key: string
  value: string
}

export const SECURITY_HEADERS: readonly SecurityHeader[] = [
  { key: "Content-Security-Policy", value: CONTENT_SECURITY_POLICY },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=()",
  },
]
