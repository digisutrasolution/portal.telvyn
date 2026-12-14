import { defineConfig, devices } from "@playwright/test";
import path from "node:path";

/**
 * Browser acceptance lane (WS-D, WEB-E2E-001; docs/launch/WS-D-PLAYWRIGHT-LANE.md).
 *
 * NOT runnable on its own: the guarded API harness
 * (apps/api/test/web-acceptance/web-acceptance.acceptance.ts, behind Gate A + Gate B and
 * the exclusive run lease) boots the API, seeds run-scoped synthetic users, writes the run
 * manifest and then starts one Playwright process per spec file with this config. Without
 * that manifest this config refuses to load, so `playwright test` can never point a
 * browser at an unguarded environment.
 *
 * The web is the production build (`next build` with NEXT_DIST_DIR, done by the heavy job
 * beforehand) served by `next start` on loopback. Chromium only, one worker, no retries,
 * no traces / videos (they would capture typed test secrets), ephemeral contexts only.
 */
const manifest = process.env.TELVYN_WEB_ACCEPTANCE_MANIFEST;
const out = process.env.TELVYN_WEB_ACCEPTANCE_OUT;
if (!manifest || !out) {
  throw new Error(
    "The browser acceptance lane runs only from the guarded harness (scripts/test/e2e-local.ps1 -Lane web-acceptance); " +
      "TELVYN_WEB_ACCEPTANCE_MANIFEST and TELVYN_WEB_ACCEPTANCE_OUT are not set.",
  );
}
const spec = process.env.TELVYN_WEB_ACCEPTANCE_SPEC ?? "all";
const WEB_PORT = 3421;

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  outputDir: path.join(out, "artifacts", spec.replace(/\.spec\.ts$/, "")),
  reporter: [["list"], ["json", { outputFile: path.join(out, "results", `${spec.replace(/\.spec\.ts$/, "")}.json`) }]],
  use: {
    baseURL: `http://127.0.0.1:${WEB_PORT}`,
    trace: "off",
    video: "off",
    screenshot: "off",
    actionTimeout: 15_000,
    navigationTimeout: 60_000,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } }],
  webServer: {
    command: `node node_modules/next/dist/bin/next start -p ${WEB_PORT} -H 127.0.0.1`,
    url: `http://127.0.0.1:${WEB_PORT}/`,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
