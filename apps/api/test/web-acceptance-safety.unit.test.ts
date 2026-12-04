import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import e2eConfig from "../vitest.e2e.config";
import webConfig from "../vitest.web-acceptance.config";
import unitConfig from "../vitest.config";

/**
 * Static safety of the browser acceptance lane (WEB-E2E-001): it must run behind exactly
 * the same fail-closed target guard as the API E2E lane and never be picked up by the
 * unit or E2E lanes.
 */
const read = (rel: string) => readFileSync(path.resolve(__dirname, rel), "utf8");

describe("web acceptance lane safety", () => {
  it("uses the E2E lane's globalSetup (Gate A + Gate B + run lease), setupFiles (worker fence) and fork pool", () => {
    expect(webConfig.test?.globalSetup).toEqual(e2eConfig.test?.globalSetup);
    expect(webConfig.test?.setupFiles).toEqual(e2eConfig.test?.setupFiles);
    expect(webConfig.test?.pool).toBe("forks");
    expect(webConfig.test?.fileParallelism).toBe(false);
    expect(webConfig.test?.include).toEqual(["test/web-acceptance/*.acceptance.ts"]);
  });

  it("is not part of the unit or E2E lanes", () => {
    // Every unit / E2E include pattern selects *.test.ts files; the harness is *.acceptance.ts.
    for (const pattern of [...(unitConfig.test?.include ?? []), ...(e2eConfig.test?.include ?? [])]) {
      expect(pattern.endsWith(".test.ts"), pattern).toBe(true);
    }
  });

  it("the harness imports the target guard first and its environment before any application module", () => {
    const imports = read("web-acceptance/web-acceptance.acceptance.ts").split("\n").filter((l) => l.startsWith("import "));
    expect(imports[0]).toBe('import "../e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import');
    expect(imports[1]).toContain('from "./web-acceptance-env"');
  });

  it("the Playwright config refuses to load outside the guarded harness and records no traces or videos", () => {
    const pw = read("../../web/playwright.config.ts");
    expect(pw).toMatch(/if \(!manifest \|\| !out\) \{\s*throw new Error/);
    expect(pw).toContain('trace: "off"');
    expect(pw).toContain('video: "off"');
    expect(pw).toContain("reuseExistingServer: false");
    expect(pw).toContain("-H 127.0.0.1");
  });
});
