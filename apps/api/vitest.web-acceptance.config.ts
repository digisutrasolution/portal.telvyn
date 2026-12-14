import { defineConfig } from "vitest/config";
import swc from "unplugin-swc";
import path from "node:path";

// Browser acceptance lane (WS-D, WEB-E2E-001; docs/launch/WS-D-PLAYWRIGHT-LANE.md).
// Same build and the SAME fail-closed target guard as vitest.e2e.config.ts:
// globalSetup runs Gate A (pre-connection) and Gate B (post-connection identity)
// and takes the exclusive run lease; setupFiles re-checks both per worker and
// joins the execution fence. The single harness file boots the API (in-process
// authn + finance, the E2E harness topology), seeds run-scoped synthetic users,
// and drives the Playwright suite in apps/web/e2e against it.
// Run ONLY via scripts/test/e2e-local.ps1 -Profile <p> -Lane web-acceptance,
// inside heavy-job.ps1. Never part of `test` or `test:e2e`.
export default defineConfig({
  plugins: [
    swc.vite({
      jsc: {
        target: "es2022",
        parser: { syntax: "typescript", decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
      },
    }),
  ],
  test: {
    environment: "node",
    globals: true,
    include: ["test/web-acceptance/*.acceptance.ts"],
    globalSetup: ["./test/e2e-global-setup.ts"],
    setupFiles: ["./test/setup-e2e.ts"],
    hookTimeout: 180_000,
    testTimeout: 1_500_000,
    fileParallelism: false,
    pool: "forks",
  },
  resolve: {
    alias: { "@": path.resolve(__dirname, "src") },
  },
});
