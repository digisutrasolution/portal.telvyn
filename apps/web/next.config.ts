import path from "node:path";
import type { NextConfig } from "next";

// HSTS is production-only so local HTTP dev is never pinned to HTTPS.
// CSP is NOT set here — it is per-request (nonce-based) in src/middleware.ts.
const isProd = process.env.NODE_ENV === "production";

// Container builds only (apps/web/Dockerfile sets NEXT_OUTPUT=standalone): emit the
// self-contained server bundle and trace dependencies from the monorepo root (pnpm
// workspace). Unset everywhere else, so `next dev`, `next build` and CI are unchanged.
const standalone = process.env.NEXT_OUTPUT === "standalone";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // WS-E F-03 interim: the console uses no next/image, so the /_next/image optimizer endpoint is
  // disabled outright (removes that request surface; no rendering change).
  images: { unoptimized: true },
  ...(standalone
    ? { output: "standalone" as const, outputFileTracingRoot: path.resolve(process.cwd(), "../..") }
    : {}),
  // Defaults to ".next"; overridable so a build can run beside a live dev
  // server (or in parallel CI) without clobbering the shared output dir.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          ...(isProd
            ? [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }]
            : []),
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
