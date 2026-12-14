import path from "node:path";
import type { NextConfig } from "next";

// HSTS is production-only so local HTTP dev is never pinned to HTTPS.
// CSP is NOT set here — it is per-request (nonce-based) in src/proxy.ts.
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
    ? {
        output: "standalone" as const,
        outputFileTracingRoot: path.resolve(process.cwd(), "../.."),
        // SEC-IMG-POSTCSS-001 (defence in depth): Next 15.5.x pinned postcss 8.4.31 (CVE-2026-45623,
        // CVE-2026-73646 HIGH; CVE-2026-69153, CVE-2026-41305 MEDIUM; all fixed in postcss 8.5.23, which
        // Next 16.5.1 pins). PostCSS is build-time only (the server runtime never loads it), so it stays
        // out of the runtime trace. Next 16 keys are route globs matched against route paths, plus
        // "next-server" for the production server trace (route globs starting with "/" do not apply
        // to it): both are listed so neither trace can carry PostCSS.
        outputFileTracingExcludes: Object.fromEntries(
          ["/**", "next-server"].map((key) => [key, ["**/node_modules/.pnpm/postcss@*/**", "**/node_modules/postcss/**"]]),
        ),
      }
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
