import { defineConfig } from "vitest/config";
import swc from "unplugin-swc";
import path from "node:path";

// Step 13 RLS verification lane (ADR-0030 A1 + docs/ADR/drafts/RLS-TXN-TENANT-CONTEXT.md).
// VERIFICATION ONLY: runs DB-level RLS gates against the ephemeral PostgreSQL service of
// .github/workflows/rls-verification.yml, profile `ci-rls`. globalSetup runs Gate A, Gate B
// PLUS the ci-rls checks (server port, migration checksums, NOLOGIN owner, FORCE, restricted
// non-owner fixture role) and takes the exclusive run lease; setupFiles re-checks the targets
// per worker and joins the execution fence (the same files as the E2E lane).
// Never part of `test` or `test:e2e`; no production code path is exercised or changed.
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
    include: ["test/rls/*.rls.ts"],
    globalSetup: ["./test/rls/rls-global-setup.ts"],
    setupFiles: ["./test/setup-e2e.ts"],
    hookTimeout: 60_000,
    testTimeout: 30_000,
    fileParallelism: false,
    pool: "forks",
  },
  resolve: {
    alias: { "@": path.resolve(__dirname, "src") },
  },
});
