import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import e2eConfig from "../vitest.e2e.config";
import webConfig from "../vitest.web-acceptance.config";
import unitConfig from "../vitest.config";
import { csrfRefusal, normaliseOrigin } from "../src/auth/csrf-origin.middleware";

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

  it("the lane's auth requests pass the CSRF origin middleware through WEB_ORIGIN, not a relaxed check", () => {
    // web-acceptance-env.ts pins the web to 127.0.0.1:3421 and sets WEB_ORIGIN to it; the
    // middleware's only allowed origin is normaliseOrigin(WEB_ORIGIN).
    const env = read("web-acceptance/web-acceptance-env.ts");
    expect(env).toContain("export const WEB_PORT = 3421;");
    expect(env).toContain("export const WEB_URL = `http://127.0.0.1:${WEB_PORT}`;");
    expect(env).toContain("process.env.WEB_ORIGIN = WEB_URL;");
    const allowed = [normaliseOrigin("http://127.0.0.1:3421")];
    // Browser (next start :3421 -> API :3411): same host, other port = same-site; JSON or no body.
    const browser = { method: "POST", origin: "http://127.0.0.1:3421", secFetchSite: "same-site" };
    expect(csrfRefusal({ ...browser, contentType: "application/json" }, allowed)).toBeNull();
    expect(csrfRefusal({ ...browser, contentType: undefined }, allowed)).toBeNull();
    // Playwright APIRequestContext (apiSignIn, refresh replay): no Origin, no Sec-Fetch-Site.
    expect(csrfRefusal({ method: "POST", origin: undefined, secFetchSite: undefined, contentType: "application/json" }, allowed)).toBeNull();
    // ...and the middleware still refuses any other origin (the lane does not weaken it).
    expect(csrfRefusal({ ...browser, origin: "http://127.0.0.1:3211", contentType: "application/json" }, allowed)?.kind).toBe("origin");
  });
});
