import type { NextConfig } from "next"
import { SECURITY_HEADERS } from "./lib/security-headers"

const nextConfig: NextConfig = {
  reactStrictMode: true,
  async headers() {
    return [
      {
        // Security headers on every route, including API routes and
        // the 404 page. See lib/security-headers.ts for the CSP
        // exceptions Next.js/auth/Vercel Analytics require.
        source: "/:path*",
        headers: [...SECURITY_HEADERS],
      },
    ]
  },
}

export default nextConfig
